// Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BitBlt, CAPTUREBLT, CreateCompatibleBitmap,
    CreateCompatibleDC, DIB_RGB_COLORS, DeleteDC, DeleteObject, GetDC, GetDIBits, HBITMAP, HDC,
    HGDIOBJ, ReleaseDC, SRCCOPY, SelectObject,
};
use windows::Win32::Storage::Xps::{PRINT_WINDOW_FLAGS, PrintWindow};
use windows::Win32::UI::WindowsAndMessaging::{GetWindowRect, IsIconic};

use crate::platform::win::windows_util::get_window_scale_factor;
use crate::protocol::{Bounds, DisplayInfo, HelperError, ScreenshotPayload};

const PW_RENDERFULLCONTENT: u32 = 0x0000_0002;
const MAX_CAPTURE_DIM: i32 = 8192;
const MAX_CAPTURE_PIXELS: usize = 16_000_000; // 16M pixels (~64 MiB BGRA) ceiling to prevent OOM

struct ScreenDcGuard(HDC);
impl Drop for ScreenDcGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = ReleaseDC(None, self.0);
        }
    }
}

struct MemDcGuard(HDC);
impl Drop for MemDcGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = DeleteDC(self.0);
        }
    }
}

struct BitmapGuard(HBITMAP);
impl Drop for BitmapGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = DeleteObject(self.0);
        }
    }
}

struct SelectGuard {
    dc: HDC,
    prev: Option<HGDIOBJ>,
}
impl SelectGuard {
    fn restore_now(&mut self) {
        if let Some(prev) = self.prev.take() {
            unsafe {
                let _ = SelectObject(self.dc, prev);
            }
        }
    }
}
impl Drop for SelectGuard {
    fn drop(&mut self) {
        self.restore_now();
    }
}

/// Mask opaque black rectangles over blocked windows in an RGBA pixel buffer.
pub fn mask_rgba_rects(
    rgba: &mut [u8],
    width: i32,
    height: i32,
    origin_x: i32,
    origin_y: i32,
    rects: &[Bounds],
) -> usize {
    let mut masked_count = 0usize;
    for r in rects {
        let x0 = (r.x - origin_x).clamp(0, width);
        let y0 = (r.y - origin_y).clamp(0, height);
        let x1 = (r.x + r.width - origin_x).clamp(0, width);
        let y1 = (r.y + r.height - origin_y).clamp(0, height);
        if x1 <= x0 || y1 <= y0 {
            continue;
        }
        masked_count += 1;
        for y in y0..y1 {
            let row = (y as usize) * (width as usize) * 4;
            for x in x0..x1 {
                let idx = row + (x as usize) * 4;
                if idx + 3 < rgba.len() {
                    rgba[idx] = 0;
                    rgba[idx + 1] = 0;
                    rgba[idx + 2] = 0;
                    rgba[idx + 3] = 255;
                }
            }
        }
    }
    masked_count
}

/// Nearest-neighbor magnification keeps every output pixel tied to one source pixel.
fn crop_2x(rgba: &[u8], width: i32, height: i32, area: &Bounds) -> Result<Vec<u8>, HelperError> {
    if area.width <= 0
        || area.height <= 0
        || area.x < 0
        || area.y < 0
        || area.width > MAX_CAPTURE_DIM / 2
        || area.height > MAX_CAPTURE_DIM / 2
        || area.x > width - area.width
        || area.y > height - area.height
        || area.width as usize * area.height as usize > MAX_CAPTURE_PIXELS / 4
    {
        return Err(HelperError::new(
            "bad_request",
            "Region exceeds the window or 2x image budget.",
        ));
    }
    let row_bytes = area.width as usize * 4;
    let mut image = Vec::with_capacity(row_bytes * area.height as usize * 4);
    for y in area.y..area.y + area.height {
        let offset = (y * width + area.x) as usize * 4;
        let start = image.len();
        for pixel in rgba[offset..offset + row_bytes].as_chunks::<4>().0 {
            image.extend_from_slice(pixel);
            image.extend_from_slice(pixel);
        }
        image.extend_from_within(start..);
    }
    Ok(image)
}

pub fn capture_png(
    target_hwnd: Option<HWND>,
    display: &DisplayInfo,
    mask_rects: &[Bounds],
    region: Option<&Bounds>,
) -> Result<(ScreenshotPayload, usize), HelperError> {
    let started = std::time::Instant::now();
    unsafe {
        let (origin_x, origin_y, width, height, scale_factor) = if let Some(hwnd) = target_hwnd {
            if IsIconic(hwnd).as_bool() {
                return Err(HelperError::new(
                    "bad_request",
                    "Target window is minimized; call computer_app(action='restore') before observing it.",
                ));
            }
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_ok()
                && rect.right > rect.left
                && rect.bottom > rect.top
            {
                (
                    rect.left,
                    rect.top,
                    rect.right - rect.left,
                    rect.bottom - rect.top,
                    get_window_scale_factor(hwnd, display.scale_factor),
                )
            } else {
                return Err(HelperError::new(
                    "unavailable",
                    "Target window has no visible bounds.",
                ));
            }
        } else if display.virtual_width > 0 && display.virtual_height > 0 {
            (
                display.virtual_left,
                display.virtual_top,
                display.virtual_width,
                display.virtual_height,
                display.scale_factor,
            )
        } else {
            (
                0,
                0,
                display.width.max(1),
                display.height.max(1),
                display.scale_factor,
            )
        };

        if width <= 0 || height <= 0 || width > MAX_CAPTURE_DIM || height > MAX_CAPTURE_DIM {
            return Err(HelperError::new(
                "unavailable",
                format!(
                    "Capture region {width}x{height} exceeds maximum dimension {MAX_CAPTURE_DIM}."
                ),
            ));
        }
        let total_pixels = (width as usize).saturating_mul(height as usize);
        if total_pixels > MAX_CAPTURE_PIXELS {
            return Err(HelperError::new(
                "unavailable",
                format!(
                    "Capture region {width}x{height} ({total_pixels} px) exceeds maximum {MAX_CAPTURE_PIXELS} pixels; scope observation to a specific window_id."
                ),
            ));
        }

        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return Err(HelperError::new(
                "unavailable",
                "GetDC(NULL) failed for screenshot capture.",
            ));
        }
        let _screen_guard = ScreenDcGuard(screen_dc);

        let mem_dc = CreateCompatibleDC(screen_dc);
        if mem_dc.is_invalid() {
            return Err(HelperError::new(
                "unavailable",
                "CreateCompatibleDC failed.",
            ));
        }
        let _mem_guard = MemDcGuard(mem_dc);

        let bmp = CreateCompatibleBitmap(screen_dc, width, height);
        if bmp.is_invalid() {
            return Err(HelperError::new(
                "unavailable",
                "CreateCompatibleBitmap failed.",
            ));
        }
        let _bmp_guard = BitmapGuard(bmp);

        let old_obj = SelectObject(mem_dc, bmp);
        let mut sel_guard = SelectGuard {
            dc: mem_dc,
            prev: Some(old_obj),
        };

        if let Some(hwnd) = target_hwnd {
            // Never silently fall back to screen BitBlt on PrintWindow failure (would leak occluding windows).
            if !PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool() {
                return Err(HelperError::new(
                    "unavailable",
                    "Window capture via PrintWindow failed; refusing screen BitBlt fallback to avoid capturing occluding windows.",
                ));
            }
        } else {
            BitBlt(
                mem_dc,
                0,
                0,
                width,
                height,
                screen_dc,
                origin_x,
                origin_y,
                SRCCOPY | CAPTUREBLT,
            )
            .map_err(|e| {
                HelperError::new("unavailable", format!("BitBlt screenshot failed: {e}"))
            })?;
        }

        // Win32 requires the bitmap NOT be selected into any DC before calling GetDIBits.
        sel_guard.restore_now();

        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height, // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bgra = vec![0u8; total_pixels * 4];
        let lines = GetDIBits(
            mem_dc,
            bmp,
            0,
            height as u32,
            Some(bgra.as_mut_ptr().cast()),
            &mut bmi,
            DIB_RGB_COLORS,
        );
        if lines != height {
            return Err(HelperError::new(
                "unavailable",
                format!("GetDIBits returned {lines} scanlines (expected {height})."),
            ));
        }

        for px in bgra.as_chunks_mut::<4>().0 {
            px.swap(0, 2);
            px[3] = 255;
        }

        let masked = if target_hwnd.is_none() && !mask_rects.is_empty() {
            mask_rgba_rects(&mut bgra, width, height, origin_x, origin_y, mask_rects)
        } else {
            0
        };

        let (origin_x, origin_y, width, height, zoom) = if let Some(area) = region {
            bgra = crop_2x(&bgra, width, height, area)?;
            (
                origin_x + area.x,
                origin_y + area.y,
                area.width * 2,
                area.height * 2,
                2,
            )
        } else {
            (origin_x, origin_y, width, height, 1)
        };
        let capture_ms = started.elapsed().as_millis() as u64;
        let encoding = std::time::Instant::now();
        let mut png_bytes = Vec::new();
        {
            let mut encoder = png::Encoder::new(&mut png_bytes, width as u32, height as u32);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            encoder.set_compression(png::Compression::Fast);
            let mut writer = encoder
                .write_header()
                .map_err(|e| HelperError::new("unavailable", format!("PNG header error: {e}")))?;
            writer
                .write_image_data(&bgra)
                .map_err(|e| HelperError::new("unavailable", format!("PNG encode error: {e}")))?;
        }

        Ok((
            ScreenshotPayload {
                zoom,
                data_base64: BASE64.encode(&png_bytes),
                capture_ms,
                encode_ms: encoding.elapsed().as_millis() as u64,
                mime_type: "image/png".to_string(),
                width: width as u32,
                height: height as u32,
                scale_factor,
                origin_x,
                origin_y,
            },
            masked,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn region_keeps_exact_source_pixels_and_rejects_outside_bounds() {
        let rgba: Vec<u8> = (0..24).collect();
        let area = Bounds {
            x: 1,
            y: 1,
            width: 2,
            height: 1,
        };
        let enlarged = crop_2x(&rgba, 3, 2, &area).unwrap();
        let row = [&rgba[16..20], &rgba[16..20], &rgba[20..24], &rgba[20..24]].concat();
        assert_eq!(enlarged, row.repeat(2));
        for x in [-1, 2, i32::MAX] {
            assert!(crop_2x(&rgba, 3, 2, &Bounds { x, ..area }).is_err());
        }
        assert!(
            crop_2x(
                &rgba,
                3,
                2,
                &Bounds {
                    height: i32::MAX,
                    ..area
                }
            )
            .is_err()
        );
    }

    #[test]
    fn mask_rgba_rects_blacks_out_blocked_window_region_only() {
        let mut buf = vec![200u8; 4 * 4 * 4]; // 4x4 image
        let rects = [Bounds {
            x: 11,
            y: 21,
            width: 2,
            height: 2,
        }];
        let count = mask_rgba_rects(&mut buf, 4, 4, 10, 20, &rects);
        assert_eq!(count, 1);
        // Pixel (0,0) untouched
        assert_eq!(&buf[0..4], &[200, 200, 200, 200]);
        // Pixel (1,1) masked to opaque black
        let idx = (4 + 1) * 4;
        assert_eq!(&buf[idx..idx + 4], &[0, 0, 0, 255]);
    }
}
