use std::{ffi::c_void, ptr::NonNull};

type Hwnd = *mut c_void;

const GW_OWNER: u32 = 4;
const GW_ENABLEDPOPUP: u32 = 6;

#[link(name = "user32")]
unsafe extern "system" {
    fn GetForegroundWindow() -> Hwnd;
    fn GetWindow(window: Hwnd, relation: u32) -> Hwnd;
    fn GetWindowThreadProcessId(window: Hwnd, process: *mut u32) -> u32;
    fn IsIconic(window: Hwnd) -> i32;
    fn IsWindowEnabled(window: Hwnd) -> i32;
    fn IsWindowVisible(window: Hwnd) -> i32;
    fn SetForegroundWindow(window: Hwnd) -> i32;
}

fn process_id(window: Hwnd) -> u32 {
    let mut process = 0;
    // SAFETY: HWND is opaque and the output pointer addresses a live u32.
    unsafe { GetWindowThreadProcessId(window, &mut process) };
    process
}

/// Returns activation to a live workspace while Settings still has the foreground.
pub(super) fn restore_workspace(settings: NonNull<c_void>, window: NonNull<c_void>) {
    let window = window.as_ptr();
    let app = std::process::id();
    // SAFETY: Windows validates these opaque handles. None are dereferenced by this code.
    unsafe {
        if GetForegroundWindow() == settings.as_ptr()
            && process_id(settings.as_ptr()) == app
            && process_id(window) == app
            && IsWindowEnabled(window) != 0
            && IsWindowVisible(window) != 0
            && IsIconic(window) == 0
        {
            let _ = SetForegroundWindow(window);
        }
    }
}

/// Handles activation of a disabled owner through its visible, enabled modal when possible.
pub(super) fn redirect_if_disabled(owner: NonNull<c_void>) -> bool {
    let owner = owner.as_ptr();
    // SAFETY: Windows validates these opaque handles. None are dereferenced by this code.
    unsafe {
        if IsWindowEnabled(owner) != 0 {
            return false;
        }

        let popup = GetWindow(owner, GW_ENABLEDPOPUP);
        let app = std::process::id();
        if !popup.is_null()
            && popup != owner
            && GetWindow(popup, GW_OWNER) == owner
            && IsWindowEnabled(popup) != 0
            && IsWindowVisible(popup) != 0
            && process_id(popup) == app
            && process_id(GetForegroundWindow()) == app
        {
            // Windows may decline activation while focus is changing.
            let _ = SetForegroundWindow(popup);
        }
        true
    }
}
