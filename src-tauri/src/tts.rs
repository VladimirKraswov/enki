use std::time::Duration;

fn port(engine: &str, voice: &str, rate: u16, text: &str) -> Result<u16, String> {
    if text.trim().is_empty() || text.chars().count() > 400 || !(75..=150).contains(&rate) {
        return Err("Некорректные параметры озвучивания".into());
    }
    match (engine, voice) {
        ("silero", "aidar" | "baya" | "eugene" | "kseniya" | "xenia") => Ok(18083),
        (
            "rhvoice",
            "aleksandr" | "aleksandr-hq" | "anna" | "arina" | "artemiy" | "elena" | "evgeniy-rus"
            | "irina" | "mikhail" | "pavel" | "tatiana" | "victoria" | "vitaliy" | "yuriy",
        ) => Ok(18082),
        _ => Err("Неизвестный синтезатор или голос".into()),
    }
}

// Mono PCM16. Speed conversion can insert LIST metadata; both engines
// can leave streaming length placeholders in the final HTTP body.
fn wav(bytes: &mut [u8]) -> Result<(), String> {
    if bytes.len() <= 44
        || !bytes.len().is_multiple_of(2)
        || &bytes[..4] != b"RIFF"
        || &bytes[8..16] != b"WAVEfmt "
        || bytes[16..24] != [16, 0, 0, 0, 1, 0, 1, 0]
        || bytes[34..36] != [16, 0]
        || bytes[32..34] != [2, 0]
    {
        return Err("Сервис не вернул звук PCM".into());
    }
    let mut offset = 36;
    let invalid = || "Некорректный WAV от синтезатора".to_owned();
    while bytes.get(offset..offset + 4) == Some(b"LIST") {
        let len = bytes.get(offset + 4..offset + 8).ok_or_else(invalid)?;
        let size = u32::from_le_bytes(len.try_into().map_err(|_| invalid())?) as usize;
        if size > bytes.len() {
            return Err(invalid());
        }
        offset += 8 + size + size % 2;
    }
    if offset + 8 >= bytes.len() || &bytes[offset..offset + 4] != b"data" {
        return Err(invalid());
    }
    let n = bytes.len() as u32;
    bytes[4..8].copy_from_slice(&(n - 8).to_le_bytes());
    bytes[offset + 4..offset + 8].copy_from_slice(&(n - offset as u32 - 8).to_le_bytes());
    Ok(())
}

#[tauri::command]
pub async fn speak_phrase(
    window: tauri::WebviewWindow,
    engine: String,
    voice: String,
    rate: u16,
    text: String,
) -> Result<tauri::ipc::Response, String> {
    if window.label() != "main" {
        return Err("Недоступно в этом окне".into());
    }
    let port = port(&engine, &voice, rate, &text)?;
    let unavailable =
        |_| "Сервис озвучивания недоступен. Проверьте подключение к домашней сети.".to_owned();
    let mut response = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(unavailable)?
        .post(format!("http://192.168.31.59:{port}/speak"))
        .json(&serde_json::json!({"text":text,"voice":voice,"rate":rate}))
        .send()
        .await
        .map_err(unavailable)?;
    if !response.status().is_success() {
        return Err(format!(
            "Ошибка озвучивания: HTTP {}",
            response.status().as_u16()
        ));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(unavailable)? {
        if bytes.len() + chunk.len() > 12 * 1024 * 1024 {
            return Err("Слишком большой ответ синтезатора".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    wav(&mut bytes)?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_routes_and_bounded_text() {
        assert_eq!(port("silero", "xenia", 100, "Привет").unwrap(), 18083);
        assert_eq!(port("rhvoice", "anna", 75, "Тест").unwrap(), 18082);
        assert!(port("silero", "anna", 100, "Тест").is_err());
        assert!(port("http://elsewhere", "anna", 100, "Тест").is_err());
        assert!(port("silero", "xenia", 100, &"я".repeat(401)).is_err());
    }
    #[test]
    fn repairs_stream_lengths() {
        let mut b =
            *b"RIFFxxxxWAVEfmt \x10\0\0\0\x01\0\x01\0\xc0]\0\0\x80\xbb\0\0\x02\0\x10\0dataxxxx\0\0";
        wav(&mut b).unwrap();
        assert_eq!(&b[4..8], &38u32.to_le_bytes());
        assert_eq!(&b[40..44], &2u32.to_le_bytes());
        assert!(wav(&mut b[..44]).is_err());
        let mut scaled = [&b[..36], b"LIST\x04\0\0\0INFOdata\xff\xff\xff\xff\x01\0"].concat();
        wav(&mut scaled).unwrap();
        assert_eq!(scaled[52..56], 2u32.to_le_bytes());
        assert_eq!(&scaled[44..48], b"INFO");
        scaled[40..44].fill(255);
        assert!(wav(&mut scaled).is_err());
    }
}
