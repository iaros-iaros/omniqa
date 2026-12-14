//! The loops over pixels of a visual test's resize (packages/web/src/visual/resample.ts), for WebAssembly. Where each output
//! pixel reads and with which weights is worked out in TypeScript and passed in, so everything here is integer arithmetic,
//! and the bytes are the ones the loops gave when they were TypeScript. Nothing is allocated: the caller lays every buffer
//! out in the module's memory (packages/web/src/image.ts) and says how long each one is, which nothing here can check
//! (resample.ts refuses a picture with fewer bytes than its size says). Inside those lengths a tap outside its row or a
//! weight outside its table stops the call with a trap.
#![no_std]

use core::slice::{from_raw_parts, from_raw_parts_mut};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

/// A sum of 12-bit fixed-point weights back to a byte, rounded and clamped.
#[inline(always)]
fn round12(sum: i32) -> u8 {
    (sum.wrapping_add(1 << 11) >> 12).clamp(0, 255) as u8
}

/// Box means of `k` pixels along one axis, the last block filled out by repeating the edge, rounded.
///
/// # Safety
/// `d` holds `w * h * ch` bytes and `out` has room for `ow * oh * ch`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn shrink_by(
    d: *const u8,
    w: usize,
    h: usize,
    ch: usize,
    k: usize,
    vertical: u32,
    out: *mut u8,
    ow: usize,
    oh: usize,
) {
    let d = unsafe { from_raw_parts(d, w * h * ch) };
    let out = unsafe { from_raw_parts_mut(out, ow * oh * ch) };
    let half = (k / 2) as u32;
    for y in 0..oh {
        for x in 0..ow {
            for c in 0..ch {
                let mut sum = 0u32;
                for j in 0..k {
                    let at = if vertical != 0 {
                        ((y * k + j).min(h - 1) * w + x) * ch + c
                    } else {
                        (y * w + (x * k + j).min(w - 1)) * ch + c
                    };
                    sum += d[at] as u32;
                }
                out[(y * ow + x) * ch + c] = ((sum + half) / k as u32) as u8;
            }
        }
    }
}

/// A vertical Lanczos reduce: `rows[o * n + i]` is the source row of output row `o`'s tap `i`, `starts[o]` where its `n`
/// weights start in `table`; `acc` is one row of scratch.
///
/// # Safety
/// `d` holds `in_rows` rows of `row_len` bytes, `out` has room for `out_len` rows, `rows` holds `out_len * n` numbers,
/// `starts` `out_len`, `table` `table_len` and `acc` `row_len`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn reduce_v(
    d: *const u8,
    row_len: usize,
    in_rows: usize,
    out: *mut u8,
    out_len: usize,
    n: usize,
    rows: *const i32,
    starts: *const i32,
    table: *const i32,
    table_len: usize,
    acc: *mut i32,
) {
    let d = unsafe { from_raw_parts(d, row_len * in_rows) };
    let out = unsafe { from_raw_parts_mut(out, row_len * out_len) };
    let rows = unsafe { from_raw_parts(rows, out_len * n) };
    let starts = unsafe { from_raw_parts(starts, out_len) };
    let table = unsafe { from_raw_parts(table, table_len) };
    let acc = unsafe { from_raw_parts_mut(acc, row_len) };
    for o in 0..out_len {
        acc.fill(0);
        let weights = &table[starts[o] as usize..][..n];
        for (i, &weight) in weights.iter().enumerate() {
            if weight == 0 {
                continue;
            }
            let src = &d[rows[o * n + i] as usize * row_len..][..row_len];
            for (a, &s) in acc.iter_mut().zip(src) {
                *a = a.wrapping_add(weight.wrapping_mul(s as i32));
            }
        }
        for (b, &a) in out[o * row_len..][..row_len].iter_mut().zip(acc.iter()) {
            *b = round12(a);
        }
    }
}

/// A horizontal Lanczos reduce: `taps[o * n + i]` is the byte offset in a row of output column `o`'s tap `i`, `starts[o]`
/// where its `n` weights start in `table`.
///
/// # Safety
/// `d` holds `h` rows of `w * ch` bytes, `out` has room for `h` rows of `out_len * ch`, `taps` holds `out_len * n` numbers,
/// `starts` `out_len` and `table` `table_len`.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn reduce_h(
    d: *const u8,
    w: usize,
    h: usize,
    ch: usize,
    out: *mut u8,
    out_len: usize,
    n: usize,
    taps: *const i32,
    starts: *const i32,
    table: *const i32,
    table_len: usize,
) {
    let row_len = w * ch;
    let d = unsafe { from_raw_parts(d, row_len * h) };
    let out = unsafe { from_raw_parts_mut(out, out_len * ch * h) };
    let taps = unsafe { from_raw_parts(taps, out_len * n) };
    let starts = unsafe { from_raw_parts(starts, out_len) };
    let table = unsafe { from_raw_parts(table, table_len) };
    // Checked once, so the loops below read without a check a byte: every tap inside a row, every weight inside the table.
    assert!(
        taps.iter()
            .all(|&tap| tap >= 0 && tap as usize + ch <= row_len)
    );
    assert!(
        starts
            .iter()
            .all(|&start| start >= 0 && start as usize + n <= table_len)
    );
    // ponytail: one, three or four bytes a pixel (a grey copy, a capture without and with alpha), the counts a picture has
    // here; another count is one more line.
    unsafe {
        match ch {
            1 => rows_h::<1>(d, row_len, out, n, taps, starts, table),
            3 => rows_h::<3>(d, row_len, out, n, taps, starts, table),
            4 => rows_h::<4>(d, row_len, out, n, taps, starts, table),
            _ => panic!(),
        }
    }
}

/// The rows of a horizontal reduce for pixels of `CH` bytes, which the compiler unrolls for each count.
///
/// # Safety
/// Every tap leaves `CH` bytes in a row of `row_len`, `taps` holds `n` of them for each of `starts`, and every start
/// leaves `n` weights in `table`: the reads are not checked.
#[inline(always)]
unsafe fn rows_h<const CH: usize>(
    d: &[u8],
    row_len: usize,
    out: &mut [u8],
    n: usize,
    taps: &[i32],
    starts: &[i32],
    table: &[i32],
) {
    let out_len = starts.len();
    for (row, dst) in d
        .chunks_exact(row_len)
        .zip(out.chunks_exact_mut(out_len * CH))
    {
        for (o, px) in dst.as_chunks_mut::<CH>().0.iter_mut().enumerate() {
            let mut sum = [0i32; CH];
            for i in 0..n {
                // In range: reduce_h checked every tap and every start, and `o` counts the `out_len` pixels of a row.
                let (weight, tap) = unsafe {
                    (
                        *table.get_unchecked(*starts.get_unchecked(o) as usize + i),
                        *taps.get_unchecked(o * n + i) as usize,
                    )
                };
                for (c, s) in sum.iter_mut().enumerate() {
                    let byte = unsafe { *row.get_unchecked(tap + c) };
                    *s = s.wrapping_add(weight.wrapping_mul(byte as i32));
                }
            }
            *px = sum.map(round12);
        }
    }
}
