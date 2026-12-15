//! Only validated square cells from the loaded PNG, never webview paths or archive entries.
use base64::Engine;
use image::{ImageEncoder, RgbaImage};
use serde_json::json;
use std::io::{Cursor, Write};
use tauri_plugin_dialog::DialogExt;

fn chunk(dst: &mut Vec<u8>, tag: &[u8; 4], data: &[u8]) {
    dst.extend(tag);
    dst.extend((data.len() as u32).to_le_bytes());
    dst.extend(data);
    if !data.len().is_multiple_of(2) {
        dst.push(0);
    }
}
fn u24(dst: &mut Vec<u8>, value: u32) {
    dst.extend(&value.to_le_bytes()[..3]);
}
fn webp(frames: &[RgbaImage], fps: u32, repeat: bool) -> Result<Vec<u8>, String> {
    let mut out = b"RIFF\0\0\0\0WEBP".to_vec();
    let size = frames[0].width();
    let mut header = vec![0x12, 0, 0, 0];
    u24(&mut header, size - 1);
    u24(&mut header, size - 1);
    chunk(&mut out, b"VP8X", &header);
    chunk(&mut out, b"ANIM", &[0, 0, 0, 0, u8::from(!repeat), 0]);
    for (i, frame) in frames.iter().enumerate() {
        let mut single = Vec::new();
        image::codecs::webp::WebPEncoder::new_lossless(&mut single)
            .write_image(frame, size, size, image::ExtendedColorType::Rgba8)
            .map_err(|_| "WebP")?;
        if single.get(12..16) != Some(b"VP8L") {
            return Err("WebP: нет VP8L".into());
        }
        let mut body = vec![0; 6];
        u24(&mut body, size - 1);
        u24(&mut body, size - 1);
        let n = i as u32;
        u24(&mut body, (n + 1) * 1000 / fps - n * 1000 / fps);
        body.push(2);
        body.extend(&single[12..]);
        chunk(&mut out, b"ANMF", &body);
    }
    let len = (out.len() - 8) as u32;
    out[4..8].copy_from_slice(&len.to_le_bytes());
    Ok(out)
}
fn spine(frames: &[RgbaImage], fps: u32) -> Result<Vec<u8>, String> {
    let size = frames[0].width();
    let mut attachments = serde_json::Map::new();
    let mut timeline = Vec::new();
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let options =
        zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    for (i, frame) in frames.iter().enumerate() {
        let name = format!("frame{i:02}");
        attachments.insert(name.clone(),json!({"type":"region","width":size,"height":size,"y":(size as f64*0.92).floor()-size as f64/2.0}));
        timeline.push(json!({"time":i as f64/fps as f64,"name":name}));
        zip.start_file(format!("images/{name}.png"), options)
            .map_err(|_| "ZIP")?;
        image::codecs::png::PngEncoder::new(&mut zip)
            .write_image(frame, size, size, image::ExtendedColorType::Rgba8)
            .map_err(|_| "PNG")?;
    }
    timeline.push(
        json!({"time":frames.len() as f64/fps as f64,"name":format!("frame{:02}",frames.len()-1)}),
    );
    let data = json!({"skeleton":{"spine":"4.2.00","images":"./images/","width":size,"height":size},"bones":[{"name":"root"}],"slots":[{"name":"sprite","bone":"root","attachment":"frame00"}],"skins":[{"name":"default","attachments":{"sprite":attachments}}],"animations":{"motion":{"slots":{"sprite":{"attachment":timeline}}}}});
    zip.start_file("motion.json", options).map_err(|_| "ZIP")?;
    serde_json::to_writer(&mut zip, &data).map_err(|_| "JSON")?;
    Ok(zip.finish().map_err(|_| "ZIP")?.into_inner())
}
fn convert(
    bytes: &[u8],
    count: u32,
    fps: u32,
    repeat: bool,
    format: &str,
) -> Result<Vec<u8>, String> {
    if !(4..=12).contains(&count)
        || !(2..=30).contains(&fps)
        || bytes.len() > 4 * 1024 * 1024
        || bytes.len() < 33
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n")
    {
        return Err("Неверные параметры ленты".into());
    }
    let size = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    if !(32..=256).contains(&size) || width != count * size || width > 2048 {
        return Err("Размеры кадров не совпадают".into());
    }
    let sheet = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
        .map_err(|_| "PNG")?
        .into_rgba8();
    let frames: Vec<_> = (0..count)
        .map(|i| image::imageops::crop_imm(&sheet, i * size, 0, size, size).to_image())
        .collect();
    match format {
        "webp" => webp(&frames, fps, repeat),
        "zip" => spine(&frames, fps),
        "gif" => {
            let mut out = Vec::new();
            {
                use image::codecs::gif::{GifEncoder, Repeat};
                let mut enc = GifEncoder::new_with_speed(&mut out, 10);
                if repeat {
                    enc.set_repeat(Repeat::Infinite).map_err(|_| "GIF")?;
                }
                for (i, mut frame) in frames.into_iter().enumerate() {
                    for px in frame.pixels_mut() {
                        if px[3] < 128 {
                            px.0 = [0; 4]
                        } else {
                            px[3] = 255
                        }
                    }
                    let n = i as u32;
                    let delay = ((n + 1) * 100 / fps - n * 100 / fps) * 10;
                    enc.encode_frame(image::Frame::from_parts(
                        frame,
                        0,
                        0,
                        image::Delay::from_numer_denom_ms(delay, 1),
                    ))
                    .map_err(|_| "GIF")?;
                }
            }
            Ok(out)
        }
        _ => Err("Неизвестный формат".into()),
    }
}
#[tauri::command]
pub async fn motion_export(
    window: tauri::WebviewWindow,
    data_url: String,
    count: u32,
    fps: u32,
    repeat: bool,
    format: String,
) -> Result<bool, String> {
    if window.label() != "main" || data_url.len() > 6 * 1024 * 1024 {
        return Err("Недопустимая лента".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(
                data_url
                    .strip_prefix("data:image/png;base64,")
                    .ok_or("PNG")?,
            )
            .map_err(|_| "PNG")?;
        let out = convert(&bytes, count, fps, repeat, &format)?;
        let Some(chosen) = window
            .dialog()
            .file()
            .set_parent(&window)
            .set_title("Экспорт анимации")
            .set_file_name(format!("motion.{format}"))
            .add_filter("Анимация", &[&format])
            .blocking_save_file()
        else {
            return Ok(false);
        };
        let path = chosen.into_path().map_err(|_| "Нужен локальный файл")?;
        if !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case(format.as_str()))
        {
            return Err(format!("Нужно расширение .{format}"));
        }
        let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("Нет каталога")?)
            .map_err(|_| "Нет доступа")?;
        tmp.write_all(&out)
            .and_then(|()| tmp.as_file().sync_all())
            .map_err(|_| "Ошибка записи")?;
        tmp.persist(path)
            .map_err(|_| "Не удалось сохранить анимацию")?;
        Ok(true)
    })
    .await
    .map_err(|_| "Экспорт отменён")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::AnimationDecoder;
    #[test]
    fn export_roundtrip() {
        let mut data = Vec::new();
        let mut sheet = RgbaImage::new(128, 32);
        for i in 0..4 {
            sheet.put_pixel(32 * i + i, 10, image::Rgba([255, 0, 0, 255]));
        }
        image::codecs::png::PngEncoder::new(&mut data)
            .write_image(&sheet, 128, 32, image::ExtendedColorType::Rgba8)
            .unwrap();
        let w = convert(&data, 4, 12, true, "webp").unwrap();
        let g = convert(&data, 4, 12, true, "gif").unwrap();
        for frames in [
            image::codecs::webp::WebPDecoder::new(Cursor::new(w))
                .unwrap()
                .into_frames(),
            image::codecs::gif::GifDecoder::new(Cursor::new(g))
                .unwrap()
                .into_frames(),
        ] {
            let decoded = frames.collect_frames().unwrap();
            assert_eq!(decoded.len(), 4);
            for (i, f) in decoded.iter().enumerate() {
                assert_eq!(f.buffer().get_pixel(i as u32, 10)[3], 255);
                assert_eq!(f.buffer().get_pixel((i as u32 + 3) % 4, 10)[3], 0);
            }
        }
        let mut z = zip::ZipArchive::new(Cursor::new(convert(&data, 4, 12, false, "zip").unwrap()))
            .unwrap();
        assert_eq!(z.len(), 5);
        let j: serde_json::Value =
            serde_json::from_reader(z.by_name("motion.json").unwrap()).unwrap();
        assert_eq!(
            j["animations"]["motion"]["slots"]["sprite"]["attachment"][3]["name"],
            "frame03"
        );
        assert!(z.by_name("images/frame03.png").is_ok());
        assert!(convert(&data, 5, 12, true, "gif").is_err());
        assert!(convert(&data, 4, 0, true, "gif").is_err());
        assert!(convert(&data, 4, 12, true, "exe").is_err());
    }
}
