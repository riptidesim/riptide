//! Writes a file whole or not at all: beside its place first, then renamed
//! into it, so neither a kill nor a full disk leaves half a file that a later
//! read takes for a whole one.

use std::{fs, io, path::Path};

pub(crate) fn write_whole(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut name = std::ffi::OsString::from(".");
    name.push(path.file_name().unwrap_or_default());
    name.push(format!(".{}.tmp", std::process::id()));
    let staged = path.with_file_name(name);
    let written = fs::write(&staged, bytes).and_then(|()| fs::rename(&staged, path));
    if written.is_err() {
        let _ = fs::remove_file(&staged);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_write_leaves_the_place_as_it_was_and_nothing_beside_it() {
        let dir = std::env::temp_dir().join(format!("riptide-whole-{}", std::process::id()));
        let place = dir.join("run.json");
        // A folder where the file goes: the write succeeds and the rename does not.
        fs::create_dir_all(place.join("kept")).unwrap();
        assert!(write_whole(&place, b"new").is_err());
        let left: Vec<_> = fs::read_dir(&dir).unwrap().collect();
        assert_eq!(left.len(), 1);
        assert!(place.join("kept").is_dir());

        fs::remove_dir_all(&place).unwrap();
        write_whole(&place, b"old").unwrap();
        write_whole(&place, b"new").unwrap();
        assert_eq!(fs::read(&place).unwrap(), b"new");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_dir_all(&dir).unwrap();
    }
}
