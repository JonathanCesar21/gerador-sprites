from __future__ import annotations

import argparse
from collections import deque
from pathlib import Path

from PIL import Image


NEIGHBORS_8 = (
    (-1, -1),
    (0, -1),
    (1, -1),
    (-1, 0),
    (1, 0),
    (-1, 1),
    (0, 1),
    (1, 1),
)


def is_likely_checker_pixel(pixel: tuple[int, int, int, int], alpha_threshold: int) -> bool:
    r, g, b, a = pixel
    if a <= alpha_threshold:
        return True
    near_gray = max(r, g, b) - min(r, g, b) <= 10
    return near_gray and r >= 205 and g >= 205 and b >= 205


def remove_edge_background(image: Image.Image, alpha_threshold: int) -> Image.Image:
    rgba = image.convert("RGBA")
    width, height = rgba.size
    pixels = rgba.load()
    visited: set[tuple[int, int]] = set()
    queue: deque[tuple[int, int]] = deque()

    for x in range(width):
        for y in (0, height - 1):
            if is_likely_checker_pixel(pixels[x, y], alpha_threshold):
                queue.append((x, y))
                visited.add((x, y))

    for y in range(height):
        for x in (0, width - 1):
            if (x, y) not in visited and is_likely_checker_pixel(pixels[x, y], alpha_threshold):
                queue.append((x, y))
                visited.add((x, y))

    while queue:
        x, y = queue.popleft()
        for dx, dy in NEIGHBORS_8:
            nx, ny = x + dx, y + dy
            if nx < 0 or ny < 0 or nx >= width or ny >= height or (nx, ny) in visited:
                continue
            if is_likely_checker_pixel(pixels[nx, ny], alpha_threshold):
                visited.add((nx, ny))
                queue.append((nx, ny))

    for x, y in visited:
        r, g, b, _a = pixels[x, y]
        pixels[x, y] = (r, g, b, 0)

    return rgba


def has_transparent_neighbor(
    pixels,
    width: int,
    height: int,
    x: int,
    y: int,
    radius: int,
    alpha_threshold: int,
) -> bool:
    for ny in range(max(0, y - radius), min(height, y + radius + 1)):
        for nx in range(max(0, x - radius), min(width, x + radius + 1)):
            if nx == x and ny == y:
                continue
            if pixels[nx, ny][3] <= alpha_threshold:
                return True
    return False


def alpha_components(image: Image.Image, alpha_threshold: int) -> list[list[tuple[int, int]]]:
    width, height = image.size
    pixels = image.load()
    visited: set[tuple[int, int]] = set()
    components: list[list[tuple[int, int]]] = []

    for y in range(height):
        for x in range(width):
            if (x, y) in visited or pixels[x, y][3] <= alpha_threshold:
                continue

            component: list[tuple[int, int]] = []
            queue: deque[tuple[int, int]] = deque([(x, y)])
            visited.add((x, y))

            while queue:
                cx, cy = queue.popleft()
                component.append((cx, cy))
                for dx, dy in NEIGHBORS_8:
                    nx, ny = cx + dx, cy + dy
                    if nx < 0 or ny < 0 or nx >= width or ny >= height or (nx, ny) in visited:
                        continue
                    if pixels[nx, ny][3] > alpha_threshold:
                        visited.add((nx, ny))
                        queue.append((nx, ny))

            components.append(component)

    return components


def remove_disconnected_specks(
    image: Image.Image,
    alpha_threshold: int,
    min_component_area: int,
) -> Image.Image:
    rgba = image.copy()
    components = alpha_components(rgba, alpha_threshold)
    if not components:
        return rgba

    largest_area = max(len(component) for component in components)
    pixels = rgba.load()
    for component in components:
        if len(component) == largest_area or len(component) >= min_component_area:
            continue
        for x, y in component:
            r, g, b, _a = pixels[x, y]
            pixels[x, y] = (r, g, b, 0)
    return rgba


def is_light_neutral_fringe(
    pixel: tuple[int, int, int, int],
    alpha_threshold: int,
    min_lightness: int,
    max_chroma: int,
) -> bool:
    r, g, b, a = pixel
    if a <= alpha_threshold:
        return False
    return max(r, g, b) - min(r, g, b) <= max_chroma and (r + g + b) / 3 >= min_lightness


def clean_light_fringe_components(
    image: Image.Image,
    alpha_threshold: int,
    min_lightness: int,
    max_chroma: int,
    edge_radius: int,
    max_component_area: int,
) -> Image.Image:
    rgba = image.copy()
    width, height = rgba.size
    pixels = rgba.load()
    candidates: set[tuple[int, int]] = set()

    for y in range(height):
        for x in range(width):
            if not is_light_neutral_fringe(pixels[x, y], alpha_threshold, min_lightness, max_chroma):
                continue
            if has_transparent_neighbor(pixels, width, height, x, y, edge_radius, alpha_threshold):
                candidates.add((x, y))

    visited: set[tuple[int, int]] = set()
    for candidate in candidates:
        if candidate in visited:
            continue
        component: list[tuple[int, int]] = []
        queue: deque[tuple[int, int]] = deque([candidate])
        visited.add(candidate)

        while queue:
            cx, cy = queue.popleft()
            component.append((cx, cy))
            for dx, dy in NEIGHBORS_8:
                nx, ny = cx + dx, cy + dy
                if (nx, ny) in candidates and (nx, ny) not in visited:
                    visited.add((nx, ny))
                    queue.append((nx, ny))

        if len(component) <= max_component_area:
            for x, y in component:
                r, g, b, _a = pixels[x, y]
                pixels[x, y] = (r, g, b, 0)

    return rgba


def clean_sprite_alpha(
    image: Image.Image,
    alpha_threshold: int,
    speck_min_area: int,
    fringe_lightness: int,
    fringe_chroma: int,
    fringe_radius: int,
    fringe_max_area: int,
) -> Image.Image:
    cleaned = remove_edge_background(image, alpha_threshold)
    cleaned = remove_disconnected_specks(cleaned, alpha_threshold, speck_min_area)
    cleaned = clean_light_fringe_components(
        cleaned,
        alpha_threshold=alpha_threshold,
        min_lightness=fringe_lightness,
        max_chroma=fringe_chroma,
        edge_radius=fringe_radius,
        max_component_area=fringe_max_area,
    )
    cleaned = remove_disconnected_specks(cleaned, alpha_threshold, speck_min_area)
    return cleaned


def alpha_bbox(image: Image.Image, alpha_threshold: int) -> tuple[int, int, int, int]:
    alpha = image.getchannel("A")
    mask = alpha.point(lambda value: 255 if value > alpha_threshold else 0)
    bbox = mask.getbbox()
    if bbox is None:
        raise ValueError("No opaque sprite pixels found after background removal.")
    return bbox


def fit_to_canvas(
    sprite: Image.Image,
    canvas_size: tuple[int, int],
    min_margin: int,
    expected_feet_y: int,
) -> Image.Image:
    canvas_w, canvas_h = canvas_size
    bbox = alpha_bbox(sprite, 8)
    cropped = sprite.crop(bbox)
    source_w, source_h = cropped.size

    max_w = canvas_w - (min_margin * 2)
    max_h = expected_feet_y - min_margin + 1
    scale = min(max_w / source_w, max_h / source_h)
    target_w = max(1, round(source_w * scale))
    target_h = max(1, round(source_h * scale))

    resized = cropped.resize((target_w, target_h), Image.Resampling.NEAREST)
    canvas = Image.new("RGBA", canvas_size, (0, 0, 0, 0))
    left = max(min_margin, (canvas_w - target_w) // 2)
    top = expected_feet_y - target_h + 1
    if top < min_margin:
        top = min_margin
    canvas.alpha_composite(resized, (left, top))
    return canvas


def main() -> int:
    parser = argparse.ArgumentParser(description="Prepare generated sprite frame for validation.")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--canvas-size", default="256x256")
    parser.add_argument("--min-margin", default=16, type=int)
    parser.add_argument("--expected-feet-y", default=236, type=int)
    parser.add_argument("--alpha-threshold", default=8, type=int)
    parser.add_argument("--speck-min-area", default=64, type=int)
    parser.add_argument("--fringe-lightness", default=150, type=int)
    parser.add_argument("--fringe-chroma", default=28, type=int)
    parser.add_argument("--fringe-radius", default=2, type=int)
    parser.add_argument("--fringe-max-area", default=96, type=int)
    args = parser.parse_args()

    canvas_w, canvas_h = (int(part) for part in args.canvas_size.lower().split("x", 1))
    image = Image.open(args.input)
    transparent = clean_sprite_alpha(
        image,
        alpha_threshold=args.alpha_threshold,
        speck_min_area=args.speck_min_area,
        fringe_lightness=args.fringe_lightness,
        fringe_chroma=args.fringe_chroma,
        fringe_radius=args.fringe_radius,
        fringe_max_area=args.fringe_max_area,
    )
    prepared = fit_to_canvas(
        transparent,
        canvas_size=(canvas_w, canvas_h),
        min_margin=args.min_margin,
        expected_feet_y=args.expected_feet_y,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    prepared.save(args.output)
    print(f"saved {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
