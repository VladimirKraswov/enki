//! Off-thread copy in the desktop executable. Input is the ordered, validated session inventory;
//! the runtime retains the maintenance fence and is the only publisher of the paired receipt.
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::{self, Read, Seek, Write},
    path::Path,
};
#[derive(Serialize)]
struct Entry {
    path: String,
    sha256: String,
    bytes: u64,
}
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid snapshot input")
}
fn dir(p: &Path) -> io::Result<()> {
    if fs::symlink_metadata(p)?.is_dir() {
        Ok(())
    } else {
        Err(invalid())
    }
}
fn valid(s: &str) -> bool {
    let p: Vec<_> = s.split('/').collect();
    let hex = |s: &str, n| {
        s.len() == n
            && s.bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    };
    let name = match p.as_slice() {
        [sh, n] if hex(sh, 16) => n,
        ["pi-cli", id, n] if id.strip_prefix("pi-legacy-").is_some_and(|v| hex(v, 48)) => n,
        _ => return false,
    };
    name.len() <= 200
        && name
            .bytes()
            .next()
            .is_some_and(|v| v.is_ascii_alphanumeric())
        && name
            .bytes()
            .all(|v| v.is_ascii_alphanumeric() || b"._-".contains(&v))
}
fn copy(data: &Path, id: &str, files: Vec<String>) -> io::Result<Vec<Entry>> {
    if !data.is_absolute()
        || id.len() != 36
        || !id.bytes().enumerate().all(|(i, c)| {
            if [8, 13, 18, 23].contains(&i) {
                c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
        || files.len() > 200_000
    {
        return Err(invalid());
    }
    let live = data.join("sessions");
    let backups = data.join("update-backups");
    dir(data)?;
    dir(&backups)?;
    let backup = backups.join(id);
    dir(&backup)?;
    let target = backup.join("sessions");
    dir(&target)?;
    let mut buf = vec![0; 1024 * 1024];
    let mut total = 0u64;
    let mut entries = Vec::with_capacity(files.len());
    for path in files {
        if !valid(&path) {
            return Err(invalid());
        }
        dir(&live)?;
        let mut from = live.clone();
        let mut to = target.clone();
        let mut parts = path.split('/').peekable();
        while let Some(part) = parts.next() {
            from.push(part);
            to.push(part);
            if parts.peek().is_some() {
                dir(&from)?;
                let mut b = fs::DirBuilder::new();
                #[cfg(unix)]
                {
                    use std::os::unix::fs::DirBuilderExt;
                    b.mode(0o700);
                }
                if let Err(e) = b.create(&to) {
                    if e.kind() != io::ErrorKind::AlreadyExists {
                        return Err(e);
                    }
                }
                dir(&to)?;
            }
        }
        if !fs::symlink_metadata(&from)?.is_file() {
            return Err(invalid());
        }
        let mut read = OpenOptions::new();
        read.read(true);
        let mut write = OpenOptions::new();
        write.create_new(true).write(true).read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            read.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
            write.mode(0o600);
        }
        let mut src = read.open(from)?;
        let meta = src.metadata()?;
        if !meta.is_file() || meta.len() > 16 * 1024u64.pow(3) - total {
            return Err(invalid());
        }
        let mut dst = write.open(to)?;
        let size = io::copy(&mut (&mut src).take(meta.len() + 1), &mut dst)?;
        if size != meta.len() {
            return Err(invalid());
        }
        dst.sync_all()?;
        dst.rewind()?;
        let mut hash = Sha256::new();
        loop {
            let n = dst.read(&mut buf)?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
        }
        total += size;
        entries.push(Entry {
            path,
            bytes: size,
            sha256: format!("{:x}", hash.finalize()),
        });
    }
    Ok(entries)
}
pub fn cli() -> io::Result<()> {
    let mut args = std::env::args_os().skip(2);
    let data = args.next().ok_or_else(invalid)?;
    let id = args
        .next()
        .and_then(|s| s.into_string().ok())
        .ok_or_else(invalid)?;
    let input = io::stdin().lock().take(64 * 1024 * 1024 + 1);
    let files: Vec<String> = serde_json::from_reader(input)?;
    let entries = copy(Path::new(&data), &id, files)?;
    serde_json::to_writer(io::stdout().lock(), &entries)?;
    io::stdout().flush()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshot_reads_written_copy_and_refuses_replay() {
        let temp = tempfile::tempdir().unwrap();
        let d = temp.path();
        let id = "12345678-1234-4321-8123-123456789abc";
        let s = "0123456789abcdef";
        fs::create_dir_all(d.join("sessions").join(s)).unwrap();
        fs::write(d.join("sessions").join(s).join("a"), b"abc").unwrap();
        fs::create_dir_all(d.join("update-backups").join(id).join("sessions")).unwrap();
        let files = vec![format!("{s}/a")];
        let v = copy(d, id, files.clone()).unwrap();
        assert_eq!(v[0].sha256, format!("{:x}", Sha256::digest(b"abc")));
        assert_eq!(v[0].bytes, 3);
        assert!(copy(d, id, files).is_err());
        assert!(!valid("../a"));
    }
}
