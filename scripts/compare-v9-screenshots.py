#!/usr/bin/env python3

import argparse
import hashlib
import json
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageEnhance
from scipy.ndimage import sobel, uniform_filter

VIEWPORT = (390, 844)
THRESHOLDS = {"aligned": 0.95, "minor": 0.80}


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def metrics(current_path, reference_path):
    current = Image.open(current_path).convert("RGB").crop((0, 0, *VIEWPORT))
    reference = Image.open(reference_path).convert("RGB").crop((0, 0, *VIEWPORT))
    a = np.asarray(current, dtype=np.float32)
    b = np.asarray(reference, dtype=np.float32)
    diff = np.abs(a - b)
    gray_a = np.dot(a[..., :3], [0.299, 0.587, 0.114])
    gray_b = np.dot(b[..., :3], [0.299, 0.587, 0.114])
    c1, c2 = 6.5025, 58.5225
    mu_a = uniform_filter(gray_a, 7)
    mu_b = uniform_filter(gray_b, 7)
    var_a = uniform_filter(gray_a * gray_a, 7) - mu_a * mu_a
    var_b = uniform_filter(gray_b * gray_b, 7) - mu_b * mu_b
    covariance = uniform_filter(gray_a * gray_b, 7) - mu_a * mu_b
    ssim_map = ((2 * mu_a * mu_b + c1) * (2 * covariance + c2)) / (
        (mu_a * mu_a + mu_b * mu_b + c1) * (var_a + var_b + c2)
    )
    edge_a = np.hypot(sobel(gray_a, 0), sobel(gray_a, 1))
    edge_b = np.hypot(sobel(gray_b, 0), sobel(gray_b, 1))
    return current, reference, {
        "mae": round(float(diff.mean()), 4),
        "rmse": round(float(np.sqrt(np.mean(diff * diff))), 4),
        "changedPixelRatio": round(float((diff.max(axis=2) > 12).mean()), 6),
        "ssim": round(float(ssim_map.mean()), 6),
        "edgeMismatch": round(float(((edge_a > 40) != (edge_b > 40)).mean()), 6),
    }


def status_for(values):
    if values["ssim"] >= THRESHOLDS["aligned"] and values["edgeMismatch"] <= 0.08:
        return "aligned"
    if values["ssim"] >= THRESHOLDS["minor"] and values["edgeMismatch"] <= 0.16:
        return "minor"
    return "review"


def difference_image(current, reference):
    diff = ImageChops.difference(current, reference)
    diff = ImageEnhance.Contrast(diff).enhance(2.5)
    return Image.blend(current, diff, 0.72)


def contact_sheet(rows, output):
    thumb_w, thumb_h = 195, 422
    gap, label_h, margin, columns = 10, 34, 10, 4
    cell_w = thumb_w * 2 + gap
    cell_h = thumb_h + label_h
    rows_count = (len(rows) + columns - 1) // columns
    sheet = Image.new("RGB", (margin * 2 + columns * cell_w + (columns - 1) * gap, margin * 2 + rows_count * cell_h + (rows_count - 1) * gap), "#e7e7e2")
    draw = ImageDraw.Draw(sheet)
    for index, row in enumerate(rows):
        column, row_index = index % columns, index // columns
        x = margin + column * (cell_w + gap)
        y = margin + row_index * (cell_h + gap)
        draw.text((x, y), f"{row['id']}  {row['status']}  SSIM {row['ssim']:.3f}", fill="#151715")
        for offset, kind in enumerate(["current", "reference"]):
            image = Image.open(row[f"{kind}File"]).convert("RGB").crop((0, 0, *VIEWPORT))
            image = image.resize((thumb_w, thumb_h), Image.Resampling.LANCZOS)
            sheet.paste(image, (x + offset * (thumb_w + gap), y + label_h))
    sheet.save(output)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", default="artifacts/v9-preview/screenshots/parity")
    parser.add_argument("--output", default="artifacts/v9-verification")
    args = parser.parse_args()
    root = Path(args.input)
    output = Path(args.output)
    output.mkdir(parents=True, exist_ok=True)
    screens = json.loads((root / "screens.json").read_text(encoding="utf-8"))
    results = []
    missing = []
    for screen in screens:
        current_path = root / f"{screen['id']}-current.png"
        reference_path = root / f"{screen['id']}-reference.png"
        if not current_path.exists() or not reference_path.exists():
            missing.append(screen["id"])
            continue
        current, reference, values = metrics(current_path, reference_path)
        status = status_for(values)
        diff_path = root / f"{screen['id']}-diff.png"
        pair_path = root / f"{screen['id']}-pair.png"
        difference_image(current, reference).save(diff_path)
        pair = Image.new("RGB", (VIEWPORT[0] * 2 + 2, VIEWPORT[1] + 2), "#e7e7e2")
        pair.paste(current, (0, 0))
        pair.paste(reference, (VIEWPORT[0] + 2, 0))
        pair.save(pair_path)
        results.append({
            "id": screen["id"],
            "label": screen["label"],
            "kind": screen["kind"],
            "status": status,
            **values,
            "currentFile": str(current_path),
            "referenceFile": str(reference_path),
            "diffFile": str(diff_path),
            "pairFile": str(pair_path),
            "currentSha256": sha256(current_path),
            "referenceSha256": sha256(reference_path),
        })
    pages = [row for row in results if row["kind"] != "overlay"]
    overlays = [row for row in results if row["kind"] == "overlay"]
    contact_sheet(pages, output / "screenshot-pages-contact-sheet.png")
    contact_sheet(overlays, output / "screenshot-overlays-contact-sheet.png")
    summary = {
        "total": len(results),
        "aligned": sum(row["status"] == "aligned" for row in results),
        "minor": sum(row["status"] == "minor" for row in results),
        "review": sum(row["status"] == "review" for row in results),
        "missing": missing,
    }
    report = {
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "viewport": {"width": VIEWPORT[0], "height": VIEWPORT[1], "unit": "dp"},
        "thresholds": THRESHOLDS,
        "summary": summary,
        "results": results,
    }
    report_path = output / "screenshot-parity-report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, ensure_ascii=False))
    print(report_path)
    if missing:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
