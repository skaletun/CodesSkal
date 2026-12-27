use std::io::{self, Read};
use windows::Win32::Globalization::{GetOEMCP, MULTI_BYTE_TO_WIDE_CHAR_FLAGS, MultiByteToWideChar};

pub struct Output {
    pub text: String,
    pub truncated: bool,
}

fn decode(bytes: &[u8], truncated: bool) -> String {
    if let Some(utf8) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return decode_utf8(utf8, truncated);
    }
    if let Some(utf16) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        return String::from_utf16_lossy(&utf16le(utf16));
    }
    // cmd /u writes UTF-16LE without a BOM. Look for an aligned Windows line ending
    // and validate the decoded text so ordinary UTF-8 output is never guessed from a NUL alone.
    let (pairs, remainder) = bytes.as_chunks::<2>();
    if (remainder.is_empty() || truncated)
        && pairs
            .windows(2)
            .any(|line| line == [[b'\r', 0], [b'\n', 0]])
        && let Ok(text) = String::from_utf16(&utf16le(bytes))
        && text
            .chars()
            .all(|ch| !ch.is_control() || matches!(ch, '\r' | '\n' | '\t'))
    {
        return text;
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => return text.to_owned(),
        Err(error) if truncated && error.error_len().is_none() => return decode_utf8(bytes, true),
        Err(_) => {}
    }
    // Legacy console programs can still emit the Windows OEM code page instead of UTF-8.
    let mut wide = vec![0u16; bytes.len()];
    let length = unsafe {
        MultiByteToWideChar(
            GetOEMCP(),
            MULTI_BYTE_TO_WIDE_CHAR_FLAGS(0),
            bytes,
            Some(&mut wide),
        )
    };
    if length > 0 {
        String::from_utf16_lossy(&wide[..length as usize])
    } else {
        decode_utf8(bytes, truncated)
    }
}

fn utf16le(bytes: &[u8]) -> Vec<u16> {
    bytes
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_le_bytes)
        .collect()
}

fn decode_utf8(bytes: &[u8], truncated: bool) -> String {
    if truncated
        && let Err(error) = std::str::from_utf8(bytes)
        && error.error_len().is_none()
    {
        return String::from_utf8_lossy(&bytes[..error.valid_up_to()]).into_owned();
    }
    String::from_utf8_lossy(bytes).into_owned()
}

pub fn collect(mut pipe: impl Read, limit: usize) -> io::Result<Output> {
    let max_bytes = limit * 4 + 8;
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut truncated = false;
    loop {
        let count = pipe.read(&mut chunk)?;
        if count == 0 {
            break;
        }
        let take = count.min(max_bytes - bytes.len());
        bytes.extend_from_slice(&chunk[..take]);
        truncated |= take != count;
    }
    // Decode the combined bytes so a pipe read never splits a multibyte character.
    let mut text = decode(&bytes, truncated);
    let mut units = 0;
    for (offset, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > limit {
            text.truncate(offset);
            truncated = true;
            break;
        }
    }
    Ok(Output { text, truncated })
}
