//! A Pi transcript is a forest (parents precede children). DFS intervals answer
//! strict ancestor queries without walking back through each message in a long chat.
use std::io::{self, Read, Write};
const LIMIT: usize = 4 * 1024 * 1024; // one million entries; a valid 64 MiB v2/v3 transcript fits
fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid Pi index")
}
fn index(mut input: impl Read, mut output: impl Write) -> io::Result<()> {
    let mut bytes = Vec::new();
    (&mut input)
        .take((LIMIT + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > LIMIT || bytes.len() % 4 != 0 {
        return Err(invalid());
    }
    let n = bytes.len() / 4;
    let mut child = vec![0usize; n + 1];
    let mut sibling = vec![0usize; n + 1];
    for (i, word) in bytes.as_chunks::<4>().0.iter().enumerate() {
        let p = u32::from_le_bytes(*word) as usize;
        if p > i {
            return Err(invalid());
        }
        sibling[i + 1] = child[p];
        child[p] = i + 1;
    }
    let mut enter = vec![0u32; n + 1];
    let mut exit = vec![0u32; n + 1];
    let mut stack = vec![(0usize, false)];
    let mut clock = 0u32;
    while let Some((node, closing)) = stack.pop() {
        if closing {
            exit[node] = clock;
            continue;
        }
        enter[node] = clock;
        clock += 1;
        stack.push((node, true));
        let mut k = child[node];
        while k != 0 {
            stack.push((k, false));
            k = sibling[k];
        }
    }
    let mut out = io::BufWriter::new(&mut output);
    for i in 1..=n {
        out.write_all(&enter[i].to_le_bytes())?;
        out.write_all(&exit[i].to_le_bytes())?;
    }
    out.flush()
}
pub fn cli() -> io::Result<()> {
    index(io::stdin().lock(), io::stdout().lock())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn intervals_match_only_strict_ancestors() {
        let parents = [0u32, 1, 1, 2, 0];
        let bytes: Vec<_> = parents.iter().flat_map(|v| v.to_le_bytes()).collect();
        let mut out = vec![];
        index(&bytes[..], &mut out).unwrap();
        let v: Vec<_> = out
            .as_chunks::<4>()
            .0
            .iter()
            .map(|s| u32::from_le_bytes(*s))
            .collect();
        for i in 0..5 {
            for j in 0..5 {
                let mut p = parents[j];
                let mut expected = false;
                while p != 0 {
                    if p as usize == i + 1 {
                        expected = true;
                        break;
                    }
                    p = parents[p as usize - 1];
                }
                assert_eq!(v[2 * i] < v[2 * j] && v[2 * j] < v[2 * i + 1], expected)
            }
        }
        assert!(index(&[1, 0, 0, 0][..], Vec::new()).is_err());
    }
}
