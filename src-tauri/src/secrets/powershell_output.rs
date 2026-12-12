//! Display a PowerShell diagnostic without including its formatted source-code excerpts.

use std::borrow::Cow;
use std::sync::LazyLock;

use quick_xml::{Reader, escape::unescape, events::Event};
use regex::Regex;

const HEADER: &str = "#< CLIXML";
const ROOT: &str = "<Objs ";
const END: &str = "</Objs>";
const NAMESPACE: &str = "http://schemas.microsoft.com/powershell/2004/04";
const GENERIC_ERROR: &str = "PowerShell reported an error.";
const SYNTAX_ERROR: &str = "PowerShell could not parse the command.";
static ANSI_STYLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\x1b\[[0-9:;]*m").expect("valid ANSI style regex"));

pub(super) fn decode<'a>(text: &'a str, script: &str, tail_was_cut: bool) -> Cow<'a, str> {
    let mut output = String::new();
    let mut consumed = 0;
    // A bootstrap file tail can start inside a frame. Without its opening tag the records
    // cannot be validated, and raw fragments can contain excerpts of the invoked command.
    if tail_was_cut
        && let Some(end) = text.find(END)
        && !text[..end].contains(HEADER)
        && (text[..end].contains("<S S=\"Error\">") || text[..end].ends_with("</S>"))
    {
        output.push_str(GENERIC_ERROR);
        consumed = end + END.len();
        if text[consumed..].starts_with(|ch| ch != '\r' && ch != '\n') {
            output.push('\n');
        }
    }
    let mut headers = text.match_indices(HEADER).peekable();
    while let Some((start, _)) = headers.next() {
        if start < consumed {
            continue;
        }
        let boundary = headers.peek().map_or(text.len(), |(next, _)| *next);
        let after_header = &text[start + HEADER.len()..boundary];
        let after_header = after_header.strip_prefix('\r').unwrap_or(after_header);
        let Some(after_header) = after_header.strip_prefix('\n') else {
            continue;
        };
        let Some(root) = after_header.find(ROOT) else {
            continue;
        };
        let (plain, xml) = after_header.split_at(root);
        if !xml
            .split('>')
            .next()
            .is_some_and(|tag| tag.contains(NAMESPACE))
        {
            continue;
        }
        let (bytes, message) = read_document(xml, script).unwrap_or_else(|| {
            let end = xml.find(END).map_or(xml.len(), |end| end + END.len());
            (end, GENERIC_ERROR.into())
        });
        output.push_str(&text[consumed..start]);
        output.push_str(plain);
        append_line(&mut output, &message);
        consumed = boundary - xml.len() + bytes;
        if !message.is_empty()
            && !output.ends_with('\n')
            && text[consumed..].starts_with(|ch| ch != '\r' && ch != '\n')
        {
            output.push('\n');
        }
    }
    if consumed == 0 {
        Cow::Borrowed(text)
    } else {
        output.push_str(&text[consumed..]);
        Cow::Owned(output)
    }
}

fn read_document(xml: &str, script: &str) -> Option<(usize, String)> {
    let mut reader = Reader::from_str(xml);
    let Event::Start(root) = reader.read_event().ok()? else {
        return None;
    };
    if root.name().as_ref() != "Objs"
        || root.try_get_attribute("xmlns").ok()??.value.as_ref() != NAMESPACE
    {
        return None;
    }
    let mut depth = 0;
    let mut record = None;
    let mut errors = String::new();
    let mut output = String::new();
    let mut has_error = false;
    loop {
        let position = reader.buffer_position() as usize;
        match reader.read_event().ok()? {
            Event::Start(element) => {
                if record.is_some() {
                    return None;
                }
                if depth == 0
                    && let Some(stream) = element.try_get_attribute("S").ok()?
                {
                    let is_error = stream.value.eq_ignore_ascii_case("error");
                    has_error |= is_error;
                    if element.name().as_ref() == "S"
                        && (is_error
                            || matches!(stream.value.as_ref(), "warning" | "verbose" | "debug"))
                    {
                        record = Some((reader.buffer_position() as usize, is_error));
                    }
                }
                depth += 1;
            }
            Event::End(_) if depth == 0 => {
                if has_error {
                    let summary = summarize_errors(&errors, script);
                    append_line(
                        &mut output,
                        if summary.is_empty() {
                            GENERIC_ERROR
                        } else {
                            &summary
                        },
                    );
                }
                return Some((reader.buffer_position() as usize, output));
            }
            Event::End(_) => {
                if let Some((start, is_error)) = record.take() {
                    let decoded = decode_escapes(&unescape(&xml[start..position]).ok()?);
                    append_line(if is_error { &mut errors } else { &mut output }, &decoded);
                }
                depth -= 1;
            }
            Event::GeneralRef(reference)
                if !matches!(reference.as_ref(), "amp" | "lt" | "gt" | "quot" | "apos")
                    && reference.resolve_char_ref().ok()?.is_none() =>
            {
                return None;
            }
            Event::Eof | Event::Decl(_) | Event::DocType(_) | Event::PI(_) => return None,
            Event::Empty(_) | Event::CData(_) | Event::Comment(_) if record.is_some() => {
                return None;
            }
            _ => {}
        }
    }
}

fn append_line(output: &mut String, text: &str) {
    if !text.is_empty() {
        if !output.is_empty() && !output.ends_with('\n') {
            output.push('\n');
        }
        output.push_str(text);
    }
}

// PowerShell escapes UTF-16 code units, including each half of surrogate pairs. Scan once so
// `_x005F_x0041_`, the spelling of a literal `_x0041_`, does not get decoded a second time.
fn decode_escapes(text: &str) -> String {
    let mut text = text;
    let mut units = Vec::new();
    while let Some((plain, escape)) = text.split_once("_x") {
        units.extend(plain.encode_utf16());
        if let Some(hex) = escape.get(..4)
            && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
            && escape.as_bytes().get(4) == Some(&b'_')
        {
            units.push(u16::from_str_radix(hex, 16).expect("four checked hex digits"));
            text = &escape[5..];
        } else {
            units.extend("_x".encode_utf16());
            text = escape;
        }
    }
    units.extend(text.encode_utf16());
    let mut decoded = String::from_utf16_lossy(&units);
    // PowerShell 7 can put ANSI styling inside CLIXML even when stderr is redirected.
    // Remove whole style sequences so the error prefixes and source layout can be recognized.
    if decoded.contains('\x1b') {
        decoded = ANSI_STYLE.replace_all(&decoded, "").into_owned();
    }
    decoded.retain(|ch| !ch.is_control() || matches!(ch, '\n' | '\r' | '\t'));
    decoded
}

fn summarize_errors(errors: &str, script: &str) -> String {
    let mut summary = String::new();
    let mut legacy = Vec::new();
    let mut had_legacy = false;
    for line in errors.lines() {
        if line.trim_start().starts_with("+ FullyQualifiedErrorId") {
            had_legacy = true;
            if let Some(message) = legacy_message(&legacy, script) {
                append_line(&mut summary, &message);
            }
            legacy.clear();
        } else {
            legacy.push(line);
        }
    }
    if had_legacy {
        return summary;
    }
    // PowerShell 7's default concise view has an explicit message prefix. Other lines can be
    // script excerpts (including the numbered excerpt printed for a parser error).
    if errors.trim_start().starts_with("ParserError:") {
        return SYNTAX_ERROR.into();
    }
    for (index, line) in legacy.iter().map(|line| line.trim()).enumerate() {
        if line == "ParserError:" {
            append_line(&mut summary, SYNTAX_ERROR);
        } else if let Some((kind, inline)) = line.split_once(':')
            && matches!(kind, "Exception" | "Write-Error" | "InvalidOperation")
        {
            if inline.is_empty() {
                if let Some(message) = concise_message(&legacy[index + 1..]) {
                    append_line(&mut summary, message);
                }
            } else {
                append_line(&mut summary, line);
            }
        }
    }
    summary
}

/// A concise error with position information puts the reason after the numbered source and
/// underline. Require the full layout before reading the message row.
fn concise_message<'a>(lines: &[&'a str]) -> Option<&'a str> {
    let [location, source, underline, message, ..] = lines else {
        return None;
    };
    if location.trim() != "Line |" {
        return None;
    }
    source.split_once('|')?.0.trim().parse::<u32>().ok()?;
    let underline = underline.trim().strip_prefix('|')?.trim();
    if underline.is_empty() || !underline.bytes().all(|byte| byte == b'~') {
        return None;
    }
    Some(message.trim().strip_prefix('|')?.trim())
}

fn legacy_message(lines: &[&str], script: &str) -> Option<String> {
    let category = lines
        .iter()
        .position(|line| line.trim_start().starts_with("+ CategoryInfo"))?;
    let context = lines[category];
    if context.contains(": ParserError:") {
        return Some(SYNTAX_ERROR.into());
    }
    let location = lines[..category]
        .iter()
        .position(|line| line.starts_with("At line:"));
    let message = lines[..location.unwrap_or(category)].join("\n");
    let message = message.trim();
    if context.ends_with("WriteErrorException")
        && let Some(reason) = after_echoed_script(message, script)
    {
        return Some(reason.into());
    }
    location?;
    if context.contains(": OperationStopped:") {
        return Some(message.into());
    }
    if context.ends_with("WriteErrorException")
        && let Some((command, reason)) = message.split_once(" : ")
        && !command.is_empty()
        && command
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Some(reason.into());
    }
    None
}

fn after_echoed_script<'a>(message: &'a str, script: &str) -> Option<&'a str> {
    if script.trim().is_empty() {
        return None;
    }
    let mut rendered = message.char_indices().filter(|(_, ch)| !ch.is_whitespace());
    for expected in script.chars().filter(|ch| !ch.is_whitespace()) {
        if rendered.next()?.1 != expected {
            return None;
        }
    }
    let (end, colon) = rendered.next()?;
    if colon != ':' {
        return None;
    }
    let reason = message[end + 1..].trim();
    (!reason.is_empty()).then_some(reason)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn document(contents: &str) -> String {
        format!("{ROOT}Version=\"1.1.0.1\" xmlns=\"{NAMESPACE}\">{contents}{END}")
    }

    #[test]
    fn preserves_plain_diagnostics_and_decodes_powershell_entities() {
        let xml = document(concat!(
            "<Obj S=\"progress\"><S>progress text</S></Obj>",
            "<S S=\"Error\">Exception: &lt;proxy&gt; &amp; _xD83E__xDDEA_ ",
            "_x005F_x0041__x001B__x000D__x000A_</S>"
        ));
        let diagnostic = format!("before\r\n{HEADER}\r\nbetween\r\n{xml}\r\nafter");
        assert_eq!(
            decode(&diagnostic, "throw", false),
            "before\r\nbetween\r\nException: <proxy> & 🧪 _x0041_\r\nafter"
        );
        let plain = "plain output #< CLIXML\n<Objs xmlns=\"other\">untouched</Objs>";
        assert_eq!(decode(plain, "", false), plain);
    }

    #[test]
    fn discards_source_in_malformed_frames_and_clipped_file_tails() {
        let xml = document("<S S=\"Error\">source fragment &unknown;</S>");
        let bad = format!("visible\n{HEADER}\n{xml}\ntrailer");
        assert_eq!(
            decode(&bad, "", false),
            format!("visible\n{GENERIC_ERROR}\ntrailer")
        );
        let partial = "source fragment</S></Objs>\ntrailer";
        assert_eq!(
            decode(partial, "", true),
            format!("{GENERIC_ERROR}\ntrailer")
        );
        let cut_head =
            format!("native\n{HEADER}\n{ROOT}xmlns=\"{NAMESPACE}\"><S S=\"Error\">source fragment");
        assert_eq!(
            decode(&cut_head, "", false),
            format!("native\n{GENERIC_ERROR}")
        );
    }

    #[test]
    fn parser_errors_do_not_include_script_excerpts() {
        let xml = document(concat!(
            "<S S=\"Error\">ParserError: _x000D__x000A_</S>",
            "<S S=\"Error\">2 | Write-Output 'private value'_x000D__x000A_</S>"
        ));
        assert_eq!(decode(&format!("{HEADER}\n{xml}"), "", false), SYNTAX_ERROR);
    }

    #[test]
    fn concise_error_preserves_the_message_when_powershell_styles_redirected_output() {
        let xml = document(concat!(
            "<S S=\"Error\">_x001B_[31;1mWrite-Error: _x001B_[31;1m",
            "proxy déjà 雪 _xD83E__xDDEA_ &amp; &lt;offline&gt; : retry",
            "_x001B_[0m_x000D__x000A_</S>"
        ));
        let framed = format!("native diagnostic\r\n{HEADER}\r\n{xml}");
        assert_eq!(
            decode(&framed, "", false),
            "native diagnostic\r\nWrite-Error: proxy déjà 雪 🧪 & <offline> : retry"
        );
    }

    #[test]
    fn concise_error_with_location_displays_only_the_reason() {
        let script = "throw 'private source'";
        let xml = document(concat!(
            "<S S=\"Error\">Exception: _x000D__x000A_</S>",
            "<S S=\"Error\">Line |_x000D__x000A_</S>",
            "<S S=\"Error\">   3 |  throw 'private source'_x000D__x000A_</S>",
            "<S S=\"Error\">     |  ~~~~~~~~~~~~~~~~~~~~~~_x000D__x000A_</S>",
            "<S S=\"Error\">     | proxy déjà 雪 &amp; &lt;offline&gt;_x000D__x000A_</S>"
        ));
        let framed = format!("{HEADER}\n{xml}");
        assert_eq!(decode(&framed, script, false), "proxy déjà 雪 & <offline>");
        let missing_underline = framed.replace("~~~~~~~~~~~~~~~~~~~~~~", "excerpt");
        assert_eq!(decode(&missing_underline, script, false), GENERIC_ERROR);
    }
}
