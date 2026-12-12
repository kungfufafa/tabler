//! Runs a PostgreSQL restore client in a private console so it can cancel its own connections.
//! The short-lived worker owns the console and the process job, never the Tauri window process.

use std::ffi::{OsStr, OsString, c_void};
use std::io::{self, Write};
use std::mem::{MaybeUninit, size_of, size_of_val};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::path::Path;
use std::ptr::{null, null_mut};

use tokio::process::Command;

const PSQL_WORKER_ARG: &str = "--tabler-psql-worker";
const PG_RESTORE_WORKER_ARG: &str = "--tabler-pg-restore-worker";
const EVENT_PREFIX: &str = "Local\\TablerPostgresStop-";
const CANCEL_GRACE_MS: u32 = 750;
const KILL_WAIT_MS: u32 = 1_000;

pub(super) struct StopEvent(OwnedHandle);

#[derive(Clone, Copy)]
pub(super) enum Client {
    Psql,
    PgRestore,
}

impl StopEvent {
    pub(super) fn signal(&self) -> io::Result<()> {
        // SAFETY: the event handle remains owned by this value throughout the call.
        check(unsafe { SetEvent(self.0.as_raw_handle()) })
    }
}

pub(super) fn wrapped_command(
    client: Client,
    program: &Path,
    args: &[String],
) -> io::Result<(Command, StopEvent)> {
    let mut command = Command::new(std::env::current_exe()?);
    let name = format!("{EVENT_PREFIX}{}", uuid::Uuid::new_v4().simple());
    let wide_name = wide(OsStr::new(&name))?;
    // SAFETY: the event name is NUL-terminated. Default security and no inherited handle.
    let event = unsafe {
        SetLastError(0);
        CreateEventW(null(), 1, 0, wide_name.as_ptr())
    };
    let create_status = io::Error::last_os_error();
    let event = own(event)?;
    if create_status.raw_os_error() == Some(ERROR_ALREADY_EXISTS) {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "PostgreSQL restore stop event already exists",
        ));
    }
    let worker_arg = match client {
        Client::Psql => PSQL_WORKER_ARG,
        Client::PgRestore => PG_RESTORE_WORKER_ARG,
    };
    command.arg(worker_arg).arg(name).arg(program).args(args);
    Ok((command, StopEvent(event)))
}

/// Called before the app initializes. A malformed invocation is handled here and
/// must never fall through into creating a normal app window.
pub(crate) fn worker_main(mut args: impl Iterator<Item = OsString>) -> Option<i32> {
    args.next()?;
    let arg = args.next()?;
    let client = match arg.to_str()? {
        PSQL_WORKER_ARG => Client::Psql,
        PG_RESTORE_WORKER_ARG => Client::PgRestore,
        _ => return None,
    };
    Some(match run_worker(client, args) {
        Ok(code) => code,
        Err(error) => {
            let _ = writeln!(io::stderr(), "Tabler PostgreSQL restore worker: {error}");
            1
        }
    })
}

fn run_worker(client: Client, mut args: impl Iterator<Item = OsString>) -> io::Result<i32> {
    let event = args
        .next()
        .filter(|name| is_stop_event_name(name))
        .ok_or_else(|| invalid("invalid PostgreSQL restore stop event name"))?;
    let program = args
        .next()
        .filter(|program| Path::new(program).is_absolute())
        .ok_or_else(|| invalid("expected an absolute PostgreSQL client executable path"))?;
    let event_name = wide(&event)?;
    // SAFETY: the event name is validated, NUL-terminated and available for this call.
    let stop = own(unsafe { OpenEventW(SYNCHRONIZE, 0, event_name.as_ptr()) })?;
    // A stop can arrive after the worker starts but before the database client launches.
    if is_signaled(&stop, 0)? {
        return Ok(1);
    }
    let child = spawn_client(&program, args)?;
    if is_signaled(&stop, 0)? {
        // The primary thread has never run. Drop the owned job without releasing
        // any of the queued SQL into the server.
        return Ok(1);
    }
    child.resume()?;
    let handles = [child.process.as_raw_handle(), stop.as_raw_handle()];
    // SAFETY: both handles stay alive. If both are signaled, the lower index wins.
    match unsafe { WaitForMultipleObjects(handles.len() as u32, handles.as_ptr(), 0, INFINITE) } {
        WAIT_OBJECT_0 => child.exit_code(),
        WAIT_STOP_EVENT => child.stop(client),
        _ => Err(io::Error::last_os_error()),
    }
}

fn is_stop_event_name(name: &OsStr) -> bool {
    name.to_str()
        .and_then(|name| name.strip_prefix(EVENT_PREFIX))
        .is_some_and(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

struct RestoreChild {
    process: OwnedHandle,
    thread: OwnedHandle,
    pid: u32,
    // The child is assigned at creation. Closing the last handle also cleans up
    // a suspended child if the worker is killed during app shutdown.
    _job: OwnedHandle,
}

impl RestoreChild {
    fn resume(&self) -> io::Result<()> {
        // SAFETY: the primary thread belongs to our newly created suspended process.
        if unsafe { ResumeThread(self.thread.as_raw_handle()) } == u32::MAX {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    fn exit_code(&self) -> io::Result<i32> {
        let mut code = 0;
        // SAFETY: process is a live handle and code is valid writable storage.
        check(unsafe { GetExitCodeProcess(self.process.as_raw_handle(), &mut code) })?;
        Ok(code as i32)
    }

    fn wait(&self, milliseconds: u32) -> io::Result<bool> {
        is_signaled(&self.process, milliseconds)
    }

    fn stop(&self, client: Client) -> io::Result<i32> {
        if self.wait(0)? {
            return self.exit_code();
        }
        let can_signal = match client {
            // psql can keep reading SQL after a query is cancelled. Its Ctrl+Break
            // handler runs on a separate thread while the primary thread is paused.
            Client::Psql => {
                // SAFETY: the handle refers to this child's original primary thread.
                (unsafe { SuspendThread(self.thread.as_raw_handle()) }) != u32::MAX
            }
            // pg_restore terminates itself after requesting cancellation. Its handler needs
            // a lock shared with the primary thread, which must stay runnable.
            Client::PgRestore => true,
        };
        if !can_signal && self.wait(0)? {
            return self.exit_code();
        }
        let console = if can_signal { send_break(self) } else { None };
        if console.is_some() && self.wait(CANCEL_GRACE_MS)? {
            return self.exit_code();
        }
        if self.wait(0)? {
            return self.exit_code();
        }
        // SAFETY: terminate only the process for which this worker owns the original handle.
        if let Err(error) = check(unsafe { TerminateProcess(self.process.as_raw_handle(), 1) })
            && !self.wait(0)?
        {
            return Err(error);
        }
        if !self.wait(KILL_WAIT_MS)? {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "PostgreSQL restore client did not exit",
            ));
        }
        self.exit_code()
    }
}

struct AttachedConsole;

impl Drop for AttachedConsole {
    fn drop(&mut self) {
        // SAFETY: this runs only in the worker process, which attached in send_break.
        unsafe { FreeConsole() };
    }
}

unsafe extern "system" fn handle_worker_break(kind: u32) -> i32 {
    i32::from(kind == CTRL_BREAK_EVENT)
}

fn send_break(child: &RestoreChild) -> Option<AttachedConsole> {
    // SAFETY: this process is the dedicated worker. Only it may change its console.
    unsafe {
        FreeConsole();
        if AttachConsole(child.pid) == 0 {
            return None;
        }
    }
    let console = AttachedConsole;
    let mut members = [0; 3];
    // SAFETY: handlers have the Win32 signature and members is valid writable storage.
    unsafe {
        if SetConsoleCtrlHandler(Some(handle_worker_break), 1) == 0 {
            return None;
        }
        let count = GetConsoleProcessList(members.as_mut_ptr(), members.len() as u32);
        let own_pid = GetCurrentProcessId();
        let window = GetConsoleWindow();
        if count != 2
            || !members[..2].contains(&own_pid)
            || !members[..2].contains(&child.pid)
            || (!window.is_null() && IsWindowVisible(window) != 0)
            || !matches!(child.wait(0), Ok(false))
        {
            return None;
        }
        // Group zero sends to this console only. Its membership was just checked.
        (GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, 0) != 0).then_some(console)
    }
}

fn spawn_client(program: &OsStr, args: impl Iterator<Item = OsString>) -> io::Result<RestoreChild> {
    let app = wide(program)?;
    let mut command_line = Vec::new();
    append_quoted(&mut command_line, program)?;
    for arg in args {
        append_quoted(&mut command_line, &arg)?;
    }
    command_line.push(0);

    let stdin = inherit_std_handle(STD_INPUT_HANDLE)?;
    let stdout = inherit_std_handle(STD_OUTPUT_HANDLE)?;
    let stderr = inherit_std_handle(STD_ERROR_HANDLE)?;
    let handles = [
        stdin.as_raw_handle(),
        stdout.as_raw_handle(),
        stderr.as_raw_handle(),
    ];
    let job = create_job()?;
    let jobs = [job.as_raw_handle()];
    let mut attributes = ProcessAttributes::new(2)?;
    attributes.update(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
    attributes.update(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;

    // SAFETY: zero is valid for these C structs. Every optional StartupInfo field
    // not explicitly selected by flags is ignored by CreateProcessW.
    let mut startup: StartupInfoEx = unsafe { std::mem::zeroed() };
    let mut process: ProcessInformation = unsafe { std::mem::zeroed() };
    startup.info.size = size_of::<StartupInfoEx>() as u32;
    startup.info.flags = STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES;
    startup.info.show_window = SW_HIDE;
    startup.info.stdin = handles[0];
    startup.info.stdout = handles[1];
    startup.info.stderr = handles[2];
    startup.attributes = attributes.as_ptr();
    // SAFETY: all pointers and attributes refer to live storage for this call.
    // The job and explicit stdio handles are attached atomically at process creation.
    check(unsafe {
        CreateProcessW(
            app.as_ptr(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_NEW_CONSOLE | CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT,
            null(),
            null(),
            &startup.info,
            &mut process,
        )
    })?;
    Ok(RestoreChild {
        process: own(process.process)?,
        thread: own(process.thread)?,
        pid: process.pid,
        _job: job,
    })
}

fn inherit_std_handle(slot: u32) -> io::Result<OwnedHandle> {
    // SAFETY: the following APIs refer to this worker and a fixed standard handle slot.
    unsafe {
        let std_handle = GetStdHandle(slot);
        if std_handle.is_null() || std_handle == INVALID_HANDLE_VALUE {
            return Err(invalid(
                "missing inherited PostgreSQL restore standard stream",
            ));
        }
        let current = GetCurrentProcess();
        let mut inherited = null_mut();
        check(DuplicateHandle(
            current,
            std_handle,
            current,
            &mut inherited,
            0,
            1,
            DUPLICATE_SAME_ACCESS,
        ))?;
        own(inherited)
    }
}

fn create_job() -> io::Result<OwnedHandle> {
    // SAFETY: an unnamed job with default security. The caller owns the returned handle.
    let job = own(unsafe { CreateJobObjectW(null(), null()) })?;
    // SAFETY: the C struct consists of integers, with valid defaults of zero.
    let mut limits: JobExtendedLimits = unsafe { std::mem::zeroed() };
    limits.basic.flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: job is a live handle, and limits points to the documented structure.
    check(unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
            (&limits as *const JobExtendedLimits).cast(),
            size_of::<JobExtendedLimits>() as u32,
        )
    })?;
    Ok(job)
}

struct ProcessAttributes(Vec<MaybeUninit<usize>>);

impl ProcessAttributes {
    fn new(count: u32) -> io::Result<Self> {
        let mut bytes = 0;
        // SAFETY: documented initial call to obtain the attribute list size.
        unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut bytes) };
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        // The list is opaque. Use pointer-sized storage to provide its required alignment.
        let mut storage = vec![MaybeUninit::uninit(); bytes.div_ceil(size_of::<usize>())];
        // SAFETY: storage is aligned and at least as large as the requested byte count.
        check(unsafe {
            InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), count, 0, &mut bytes)
        })?;
        Ok(Self(storage))
    }

    fn as_ptr(&mut self) -> *mut c_void {
        self.0.as_mut_ptr().cast()
    }

    fn update(&mut self, attribute: usize, handles: &[RawHandle]) -> io::Result<()> {
        // SAFETY: the initialized list is writable and handles remains valid through CreateProcessW.
        check(unsafe {
            UpdateProcThreadAttribute(
                self.as_ptr(),
                0,
                attribute,
                handles.as_ptr().cast(),
                size_of_val(handles),
                null_mut(),
                null_mut(),
            )
        })
    }
}

impl Drop for ProcessAttributes {
    fn drop(&mut self) {
        // SAFETY: new initializes the attribute list before constructing this wrapper.
        unsafe { DeleteProcThreadAttributeList(self.as_ptr()) };
    }
}

fn wide(value: &OsStr) -> io::Result<Vec<u16>> {
    let mut words: Vec<_> = value.encode_wide().collect();
    if words.contains(&0) {
        return Err(invalid("process argument contains a NUL"));
    }
    words.push(0);
    Ok(words)
}

// Encode Windows CRT arguments losslessly, including empty arguments, embedded
// quotes and trailing backslashes. Use UTF-16 so paths do not round-trip through UTF-8.
fn append_quoted(line: &mut Vec<u16>, arg: &OsStr) -> io::Result<()> {
    const QUOTE: u16 = b'"' as u16;
    const BACKSLASH: u16 = b'\\' as u16;
    if !line.is_empty() {
        line.push(b' ' as u16);
    }
    line.push(QUOTE);
    let mut slashes = 0;
    for word in arg.encode_wide() {
        match word {
            0 => return Err(invalid("process argument contains a NUL")),
            BACKSLASH => {
                slashes += 1;
                continue;
            }
            QUOTE => line.extend(std::iter::repeat_n(BACKSLASH, slashes * 2 + 1)),
            _ => line.extend(std::iter::repeat_n(BACKSLASH, slashes)),
        }
        slashes = 0;
        line.push(word);
    }
    line.extend(std::iter::repeat_n(BACKSLASH, slashes * 2));
    line.push(QUOTE);
    Ok(())
}

fn own(handle: RawHandle) -> io::Result<OwnedHandle> {
    if handle.is_null() || handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: callers transfer the handle returned by an API that grants ownership.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn check(success: i32) -> io::Result<()> {
    if success == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

fn is_signaled(handle: &OwnedHandle, milliseconds: u32) -> io::Result<bool> {
    // SAFETY: the owned process or event handle remains alive for the wait.
    match unsafe { WaitForSingleObject(handle.as_raw_handle(), milliseconds) } {
        WAIT_OBJECT_0 => Ok(true),
        WAIT_TIMEOUT => Ok(false),
        _ => Err(io::Error::last_os_error()),
    }
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

const ERROR_ALREADY_EXISTS: i32 = 183;
const SYNCHRONIZE: u32 = 0x0010_0000;
const WAIT_OBJECT_0: u32 = 0;
const WAIT_STOP_EVENT: u32 = 1;
const WAIT_TIMEOUT: u32 = 258;
const INFINITE: u32 = u32::MAX;
const INVALID_HANDLE_VALUE: RawHandle = -1_isize as RawHandle;
const CTRL_BREAK_EVENT: u32 = 1;
const CREATE_SUSPENDED: u32 = 0x0000_0004;
const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
const STARTF_USESHOWWINDOW: u32 = 0x0000_0001;
const STARTF_USESTDHANDLES: u32 = 0x0000_0100;
const SW_HIDE: u16 = 0;
const STD_INPUT_HANDLE: u32 = -10_i32 as u32;
const STD_OUTPUT_HANDLE: u32 = -11_i32 as u32;
const STD_ERROR_HANDLE: u32 = -12_i32 as u32;
const DUPLICATE_SAME_ACCESS: u32 = 0x0000_0002;
const PROC_THREAD_ATTRIBUTE_HANDLE_LIST: usize = 0x0002_0002;
const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000d;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION: u32 = 9;

#[repr(C)]
struct StartupInfo {
    size: u32,
    reserved: *mut u16,
    desktop: *mut u16,
    title: *mut u16,
    x: u32,
    y: u32,
    x_size: u32,
    y_size: u32,
    x_chars: u32,
    y_chars: u32,
    fill: u32,
    flags: u32,
    show_window: u16,
    reserved2_size: u16,
    reserved2: *mut u8,
    stdin: RawHandle,
    stdout: RawHandle,
    stderr: RawHandle,
}

#[repr(C)]
struct StartupInfoEx {
    info: StartupInfo,
    attributes: *mut c_void,
}

#[repr(C)]
struct ProcessInformation {
    process: RawHandle,
    thread: RawHandle,
    pid: u32,
    thread_id: u32,
}

#[repr(C)]
struct JobBasicLimits {
    process_time: i64,
    job_time: i64,
    flags: u32,
    min_working_set: usize,
    max_working_set: usize,
    active_processes: u32,
    affinity: usize,
    priority: u32,
    scheduling: u32,
}

#[repr(C)]
struct JobExtendedLimits {
    basic: JobBasicLimits,
    io_counters: [u64; 6],
    process_memory: usize,
    job_memory: usize,
    peak_process_memory: usize,
    peak_job_memory: usize,
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn SetLastError(code: u32);
    fn CreateEventW(
        security: *const c_void,
        manual_reset: i32,
        signaled: i32,
        name: *const u16,
    ) -> RawHandle;
    fn OpenEventW(access: u32, inherit: i32, name: *const u16) -> RawHandle;
    fn SetEvent(event: RawHandle) -> i32;
    fn WaitForSingleObject(handle: RawHandle, milliseconds: u32) -> u32;
    fn WaitForMultipleObjects(
        count: u32,
        handles: *const RawHandle,
        all: i32,
        milliseconds: u32,
    ) -> u32;
    fn GetExitCodeProcess(process: RawHandle, code: *mut u32) -> i32;
    fn SuspendThread(thread: RawHandle) -> u32;
    fn ResumeThread(thread: RawHandle) -> u32;
    fn TerminateProcess(process: RawHandle, exit_code: u32) -> i32;
    fn FreeConsole() -> i32;
    fn AttachConsole(pid: u32) -> i32;
    fn GetConsoleProcessList(members: *mut u32, slots: u32) -> u32;
    fn GetConsoleWindow() -> RawHandle;
    fn SetConsoleCtrlHandler(
        handler: Option<unsafe extern "system" fn(u32) -> i32>,
        add: i32,
    ) -> i32;
    fn GenerateConsoleCtrlEvent(kind: u32, group: u32) -> i32;
    fn GetCurrentProcessId() -> u32;
    fn GetCurrentProcess() -> RawHandle;
    fn GetStdHandle(slot: u32) -> RawHandle;
    fn DuplicateHandle(
        source_process: RawHandle,
        source: RawHandle,
        target_process: RawHandle,
        target: *mut RawHandle,
        access: u32,
        inherit: i32,
        options: u32,
    ) -> i32;
    fn CreateJobObjectW(security: *const c_void, name: *const u16) -> RawHandle;
    fn SetInformationJobObject(
        job: RawHandle,
        class: u32,
        information: *const c_void,
        size: u32,
    ) -> i32;
    fn InitializeProcThreadAttributeList(
        list: *mut c_void,
        count: u32,
        flags: u32,
        size: *mut usize,
    ) -> i32;
    fn UpdateProcThreadAttribute(
        list: *mut c_void,
        flags: u32,
        attribute: usize,
        value: *const c_void,
        size: usize,
        previous: *mut c_void,
        returned_size: *mut usize,
    ) -> i32;
    fn DeleteProcThreadAttributeList(list: *mut c_void);
    fn CreateProcessW(
        application: *const u16,
        command_line: *mut u16,
        process_security: *const c_void,
        thread_security: *const c_void,
        inherit: i32,
        flags: u32,
        environment: *const c_void,
        cwd: *const u16,
        startup: *const StartupInfo,
        process: *mut ProcessInformation,
    ) -> i32;
}

#[link(name = "user32")]
unsafe extern "system" {
    fn IsWindowVisible(window: RawHandle) -> i32;
}
