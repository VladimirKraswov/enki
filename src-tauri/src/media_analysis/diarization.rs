use super::{ms, run, Pipeline, Speech};
use std::{collections::BTreeMap, path::Path, process::Command};

#[derive(Debug, PartialEq)]
struct Turn {
    start: u64,
    end: u64,
    speaker: u16,
}

fn parse_turns(output: &[u8], duration_ms: u64) -> Vec<Turn> {
    let output = String::from_utf8_lossy(output);
    let mut turns: Vec<_> = output
        .lines()
        .filter_map(|line| {
            let mut cells = line.split_ascii_whitespace();
            let start: f64 = cells.next()?.parse().ok()?;
            if cells.next()? != "--" {
                return None;
            }
            let end: f64 = cells.next()?.parse().ok()?;
            let speaker: u16 = cells.next()?.strip_prefix("speaker_")?.parse().ok()?;
            if !start.is_finite() || !end.is_finite() || start < 0.0 {
                return None;
            }
            let (start, end) = (ms(start).min(duration_ms), ms(end).min(duration_ms));
            (end > start).then_some(Turn {
                start,
                end,
                speaker,
            })
        })
        .collect();
    turns.sort_by_key(|turn| turn.start);
    turns
}

fn assign(speech: &mut [Speech], turns: &[Turn]) {
    // Recognition segments are not padded or split by guessing where the words
    // fell. If several voices compete or coverage is weak, keep the line unlabeled.
    let mut names = BTreeMap::new();
    for turn in turns {
        let next = names.len() + 1;
        names.entry(turn.speaker).or_insert(next);
    }
    let mut first = 0;
    for line in speech {
        while turns
            .get(first)
            .is_some_and(|turn| turn.end <= line.start_ms)
        {
            first += 1;
        }
        let mut overlaps = BTreeMap::<u16, (u64, u64)>::new();
        for turn in turns[first..]
            .iter()
            .take_while(|turn| turn.start < line.end_ms)
        {
            let start = turn.start.max(line.start_ms);
            let end = turn.end.min(line.end_ms);
            let (length, last_end) = overlaps.entry(turn.speaker).or_default();
            *length += end.saturating_sub(start.max(*last_end));
            *last_end = (*last_end).max(end);
        }
        let mut ranked: Vec<_> = overlaps.into_iter().collect();
        ranked.sort_by_key(|(_, (overlap, _))| std::cmp::Reverse(*overlap));
        if let Some((speaker, (best, _))) = ranked.first() {
            let length = line.end_ms - line.start_ms;
            let next = ranked.get(1).map_or(0, |(_, (length, _))| *length);
            if *best * 100 >= length * 60 && next * 100 <= length * 25 {
                line.speaker = names.get(speaker).copied();
            }
        }
    }
}

pub(super) fn label(
    work: &Pipeline<'_>,
    exe: &Path,
    models: &Path,
    speech: &mut [Speech],
    duration_ms: u64,
) -> Result<bool, String> {
    let output = run(
        Command::new(exe)
            .current_dir(work.tmp)
            .arg(format!(
                "--segmentation.pyannote-model={}",
                models.join("segmentation.onnx").display()
            ))
            .arg(format!(
                "--embedding.model={}",
                models.join("embedding.onnx").display()
            ))
            .args([
                "--segmentation.num-threads=2",
                "--embedding.num-threads=2",
                "speech.wav",
            ]),
        work.deadline,
        work.cancel,
        "Разделение голосов",
    )?;
    let turns = parse_turns(&output.stdout, duration_ms);
    assign(speech, &turns);
    Ok(speech.iter().any(|line| line.speaker.is_some()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repeated_speaker_keeps_label_but_overlapping_speech_is_not_guessed() {
        let turns = parse_turns(b"config ignored\n0.000 -- 1.000 speaker_07\n1.000 -- 2.000 speaker_06\n1.100 -- 1.900 speaker_07\n2.100 -- 3.000 speaker_07\n3.100 -- 4.000 speaker_06 confidence=0.81", 4000);
        let mut lines: Vec<_> = [(50, 950), (1050, 1950), (2200, 2800), (3100, 3900)]
            .into_iter()
            .map(|(start_ms, end_ms)| Speech {
                start_ms,
                end_ms,
                text: String::new(),
                speaker: None,
            })
            .collect();
        assign(&mut lines, &turns);
        assert_eq!(
            lines.iter().map(|line| line.speaker).collect::<Vec<_>>(),
            [Some(1), None, Some(1), Some(2)]
        );
    }
}
