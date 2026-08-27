from __future__ import annotations

import argparse
from pathlib import Path

from PIL import Image


def shifted_frame(frame: Image.Image, offset_y: int) -> Image.Image:
    output = Image.new("RGBA", frame.size, (0, 0, 0, 0))
    output.alpha_composite(frame, (0, offset_y))
    return output


def main() -> int:
    parser = argparse.ArgumentParser(description="Create a simple four-frame idle spritesheet from one approved frame.")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()

    base = Image.open(args.input).convert("RGBA")
    frame_w, frame_h = base.size
    frames = [
        shifted_frame(base, 0),
        shifted_frame(base, 1),
        shifted_frame(base, 0),
        shifted_frame(base, 1),
    ]

    sheet = Image.new("RGBA", (frame_w * len(frames), frame_h), (0, 0, 0, 0))
    for index, frame in enumerate(frames):
        sheet.alpha_composite(frame, (index * frame_w, 0))

    args.output.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(args.output)
    print(f"saved {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
