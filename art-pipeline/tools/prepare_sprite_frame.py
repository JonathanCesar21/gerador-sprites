from __future__ import annotations

import argparse
from collections import deque
from pathlib import Path
from statistics import median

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


def pixel_color_distance(pixel: tuple[int, int, int, int], color: tuple[int, int, int]) -> int:
    return max(abs(pixel[index] - color[index]) for index in range(3))


def estimate_corner_background_color(
    image: Image.Image,
    alpha_threshold: int,
    background_tolerance: int,
    background_color: tuple[int, int, int] | None = None,
) -> tuple[int, int, int] | None:
    if background_color is not None:
        return background_color
    width, height = image.size
    patch = max(4, min(16, min(width, height) // 32))
    pixels = image.load()
    samples: list[tuple[int, int, int]] = []
    corners = (
        (0, 0),
        (width - patch, 0),
        (0, height - patch),
        (width - patch, height - patch),
    )
    for left, top in corners:
        for y in range(max(0, top), min(height, top + patch)):
            for x in range(max(0, left), min(width, left + patch)):
                r, g, b, a = pixels[x, y]
                if a > alpha_threshold:
                    samples.append((r, g, b))

    if len(samples) < 16:
        return None

    color = tuple(int(round(median(channel))) for channel in zip(*samples))
    spread = max(
        max(sample[channel] for sample in samples) - min(sample[channel] for sample in samples)
        for channel in range(3)
    )
    if spread > max(background_tolerance * 2, 48):
        return None
    return color


def estimate_outline_color(
    pixels,
    width: int,
    height: int,
    core_mask: bytearray,
    background_mask: bytearray,
    background_color: tuple[int, int, int],
) -> tuple[int, int, int]:
    if max(background_color) <= 96:
        return background_color

    candidates: list[tuple[int, int, int]] = []
    for y in range(height):
        for x in range(width):
            index = y * width + x
            if not core_mask[index]:
                continue
            if any(
                0 <= x + dx < width
                and 0 <= y + dy < height
                and background_mask[(y + dy) * width + x + dx]
                for dx, dy in NEIGHBORS_8
            ):
                r, g, b, a = pixels[x, y]
                if a > 8:
                    candidates.append((r, g, b))
    if not candidates:
        return (24, 24, 24)
    return min(candidates, key=lambda color: sum(color))


def remove_color_edge_background(
    image: Image.Image,
    alpha_threshold: int,
    background_tolerance: int,
    contour_radius: int,
    background_color: tuple[int, int, int] | None = None,
) -> Image.Image:
    rgba = image.copy()
    width, height = rgba.size
    pixels = rgba.load()
    background_color = estimate_corner_background_color(
        rgba,
        alpha_threshold,
        background_tolerance,
        background_color=background_color,
    )
    if background_color is None:
        return rgba

    total_pixels = width * height
    background_mask = bytearray(total_pixels)
    core_mask = bytearray(total_pixels)
    for y in range(height):
        for x in range(width):
            index = y * width + x
            pixel = pixels[x, y]
            if pixel[3] <= alpha_threshold or pixel_color_distance(pixel, background_color) <= background_tolerance:
                background_mask[index] = 1
            elif pixel[3] > alpha_threshold:
                core_mask[index] = 1

    if not any(core_mask) or not any(background_mask):
        return rgba

    protected_contour = bytearray(total_pixels)
    radius = max(0, min(3, contour_radius))
    if radius:
        for y in range(height):
            for x in range(width):
                if not core_mask[y * width + x]:
                    continue
                for dy in range(-radius, radius + 1):
                    for dx in range(-radius, radius + 1):
                        if dx * dx + dy * dy > radius * radius:
                            continue
                        nx, ny = x + dx, y + dy
                        if 0 <= nx < width and 0 <= ny < height and background_mask[ny * width + nx]:
                            protected_contour[ny * width + nx] = 1

    queue: deque[int] = deque()
    visited = bytearray(total_pixels)
    for x in range(width):
        for y in (0, height - 1):
            index = y * width + x
            if background_mask[index] and not visited[index]:
                queue.append(index)
                visited[index] = 1
    for y in range(height):
        for x in (0, width - 1):
            index = y * width + x
            if background_mask[index] and not visited[index]:
                queue.append(index)
                visited[index] = 1

    while queue:
        index = queue.popleft()
        y, x = divmod(index, width)
        for dx, dy in NEIGHBORS_8:
            nx, ny = x + dx, y + dy
            if nx < 0 or ny < 0 or nx >= width or ny >= height:
                continue
            neighbor_index = ny * width + nx
            if visited[neighbor_index] or not background_mask[neighbor_index]:
                continue
            visited[neighbor_index] = 1
            queue.append(neighbor_index)

    outline_color = estimate_outline_color(
        pixels,
        width,
        height,
        core_mask,
        background_mask,
        background_color,
    )
    for index, is_visited in enumerate(visited):
        if not is_visited:
            continue
        y, x = divmod(index, width)
        if protected_contour[index]:
            if max(background_color) > 96:
                pixels[x, y] = (*outline_color, 255)
            continue
        r, g, b, _a = pixels[x, y]
        pixels[x, y] = (r, g, b, 0)

    return rgba


def remove_edge_background(
    image: Image.Image,
    alpha_threshold: int,
    background_tolerance: int = 24,
    contour_radius: int = 2,
    background_color: tuple[int, int, int] | None = None,
) -> Image.Image:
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

    return remove_color_edge_background(
        rgba,
        alpha_threshold=alpha_threshold,
        background_tolerance=background_tolerance,
        contour_radius=contour_radius,
        background_color=background_color,
    )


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
    background_tolerance: int = 24,
    contour_radius: int = 2,
    background_color: tuple[int, int, int] | None = None,
) -> Image.Image:
    cleaned = remove_edge_background(
        image,
        alpha_threshold,
        background_tolerance=background_tolerance,
        contour_radius=contour_radius,
        background_color=background_color,
    )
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


def parse_rgb_color(value: str) -> tuple[int, int, int] | None:
    if not value or value.lower() == "auto":
        return None
    parts = value.replace(" ", "").split(",")
    if len(parts) != 3:
        raise argparse.ArgumentTypeError("Use R,G,B, for example 0,0,0, or auto.")
    try:
        color = tuple(int(part) for part in parts)
    except ValueError as exc:
        raise argparse.ArgumentTypeError("Background color must contain integers.") from exc
    if any(channel < 0 or channel > 255 for channel in color):
        raise argparse.ArgumentTypeError("Background color channels must be between 0 and 255.")
    return color


def dense_alpha_bbox(
    image: Image.Image,
    alpha_threshold: int,
    density_ratio: float,
    min_pixels: int,
) -> tuple[int, int, int, int]:
    full_bbox = alpha_bbox(image, alpha_threshold)
    left, top, right, bottom = full_bbox
    pixels = image.load()
    column_counts = {x: 0 for x in range(left, right)}
    row_counts = {y: 0 for y in range(top, bottom)}

    for y in range(top, bottom):
        for x in range(left, right):
            if pixels[x, y][3] > alpha_threshold:
                column_counts[x] += 1
                row_counts[y] += 1

    max_column = max(column_counts.values(), default=0)
    max_row = max(row_counts.values(), default=0)
    column_threshold = max(min_pixels, round(max_column * density_ratio))
    row_threshold = max(min_pixels, round(max_row * density_ratio))
    dense_columns = [x for x, count in column_counts.items() if count >= column_threshold]
    dense_rows = [y for y, count in row_counts.items() if count >= row_threshold]

    if not dense_columns or not dense_rows:
        return full_bbox

    return (
        min(dense_columns),
        min(dense_rows),
        max(dense_columns) + 1,
        max(dense_rows) + 1,
    )


def clamp(value: int, minimum: int, maximum: int) -> int:
    if maximum < minimum:
        return minimum
    return max(minimum, min(maximum, value))


def fit_to_canvas(
    sprite: Image.Image,
    canvas_size: tuple[int, int],
    min_margin: int,
    expected_feet_y: int,
    target_apparent_height: int = 0,
    scale_density_ratio: float = 0.12,
    scale_min_pixels: int = 6,
) -> Image.Image:
    canvas_w, canvas_h = canvas_size
    bbox = alpha_bbox(sprite, 8)
    scale_bbox = dense_alpha_bbox(
        sprite,
        alpha_threshold=8,
        density_ratio=scale_density_ratio,
        min_pixels=scale_min_pixels,
    ) if target_apparent_height > 0 else bbox
    cropped = sprite.crop(bbox)
    source_w, source_h = cropped.size
    scale_h = max(1, scale_bbox[3] - scale_bbox[1])

    max_w = canvas_w - (min_margin * 2)
    max_h = expected_feet_y - min_margin + 1
    fit_scale = min(max_w / source_w, max_h / source_h)
    target_scale = target_apparent_height / scale_h if target_apparent_height > 0 else fit_scale
    scale = min(target_scale, fit_scale)
    target_w = max(1, round(source_w * scale))
    target_h = max(1, round(source_h * scale))

    resized = cropped.resize((target_w, target_h), Image.Resampling.NEAREST)
    canvas = Image.new("RGBA", canvas_size, (0, 0, 0, 0))
    scale_center_x = ((scale_bbox[0] - bbox[0]) + ((scale_bbox[2] - scale_bbox[0]) / 2)) * scale
    left = round((canvas_w / 2) - scale_center_x)
    left = clamp(left, min_margin, canvas_w - min_margin - target_w)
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
    parser.add_argument("--background-tolerance", default=24, type=int)
    parser.add_argument("--contour-radius", default=2, type=int)
    parser.add_argument("--background-color", default="auto", type=parse_rgb_color)
    parser.add_argument("--target-apparent-height", default=0, type=int)
    parser.add_argument("--scale-density-ratio", default=0.12, type=float)
    parser.add_argument("--scale-min-pixels", default=6, type=int)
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
        background_tolerance=args.background_tolerance,
        contour_radius=args.contour_radius,
        background_color=args.background_color,
    )
    prepared = fit_to_canvas(
        transparent,
        canvas_size=(canvas_w, canvas_h),
        min_margin=args.min_margin,
        expected_feet_y=args.expected_feet_y,
        target_apparent_height=args.target_apparent_height,
        scale_density_ratio=args.scale_density_ratio,
        scale_min_pixels=args.scale_min_pixels,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    prepared.save(args.output)
    print(f"saved {args.output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
