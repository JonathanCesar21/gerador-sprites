from __future__ import annotations

import argparse
import re
from pathlib import Path

from PIL import Image


def parse_size(value: str) -> tuple[int, int]:
    match = re.fullmatch(r"\s*(\d+)x(\d+)\s*", value.lower())
    if not match:
        raise argparse.ArgumentTypeError("Use o formato LxA, por exemplo 256x256.")
    return int(match.group(1)), int(match.group(2))


def load_frames(image: Image.Image, frame_size: tuple[int, int], expected_frames: int) -> list[Image.Image]:
    if image.format == "GIF" or getattr(image, "n_frames", 1) > 1:
        frames: list[Image.Image] = []
        for index in range(image.n_frames):
            image.seek(index)
            frames.append(image.convert("RGBA").copy())
        return frames[:expected_frames] if expected_frames > 0 else frames

    frame_w, frame_h = frame_size
    if frame_w <= 0 or frame_h <= 0:
        return []
    source = image.convert("RGBA")
    frames = []
    for top in range(0, source.height - frame_h + 1, frame_h):
        for left in range(0, source.width - frame_w + 1, frame_w):
            if expected_frames > 0 and len(frames) >= expected_frames:
                return frames
            frames.append(source.crop((left, top, left + frame_w, top + frame_h)))
    return frames


def save_slow_gif(
    frames: list[Image.Image],
    output: Path,
    fps: int,
    scale: int,
) -> None:
    if not frames:
        raise ValueError("Nenhum frame encontrado para gerar o preview.")
    duration_ms = max(1, round(1000 / fps))
    resized = [
        frame.resize((frame.width * scale, frame.height * scale), Image.Resampling.NEAREST)
        for frame in frames
    ]
    output.parent.mkdir(parents=True, exist_ok=True)
    resized[0].save(
        output,
        save_all=True,
        append_images=resized[1:],
        duration=duration_ms,
        loop=0,
        disposal=2,
        transparency=0,
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="Create a slower GIF preview without changing the source asset.")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--fps", default=2, type=int)
    parser.add_argument("--frame-size", default="256x256", type=parse_size)
    parser.add_argument("--expected-frames", default=0, type=int)
    parser.add_argument("--scale", default=1, type=int)
    args = parser.parse_args()

    if args.fps <= 0:
        raise SystemExit("FPS deve ser maior que zero.")
    if args.scale <= 0:
        raise SystemExit("A escala deve ser maior que zero.")

    with Image.open(args.input) as image:
        frames = load_frames(image, args.frame_size, args.expected_frames)
    save_slow_gif(frames, args.output, args.fps, args.scale)
    print(f"Preview lento criado: {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
