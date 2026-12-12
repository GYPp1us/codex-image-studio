"""Bounded registration of a fitted local edit from its *unmodified* margins."""
from __future__ import annotations

import cv2
import numpy as np
from PIL import Image

import image_runtime as imaging


def _pixels(image, left, top, width, height):
    # Never materialize a large libvips canvas. The longest strip is 2048 + 2*48.
    if isinstance(image, Image.Image):
        tile = image.crop((left, top, left + width, top + height))
    else:
        tile = imaging.to_pil(image.crop(left, top, width, height))
    if 'A' in tile.getbands() or 'transparency' in tile.info:
        rgba = tile.convert('RGBA')
        tile = Image.new('RGB', tile.size, (128, 128, 128))
        tile.paste(rgba, mask=rgba.getchannel('A'))
    return np.asarray(tile.convert('RGB'))


def _peak(profile):
    """Only vote on an observable axis. A straight line constrains its normal."""
    peak = int(profile.argmax())
    if peak in (0, len(profile) - 1):
        return None
    # Competing maxima farther than the immediate sampling lobe imply aliasing.
    others = profile[np.abs(np.arange(len(profile)) - peak) > 2]
    if not others.size or profile[peak] - others.max() < .04:
        return None
    return peak - len(profile) // 2


def _evidence(original, fitted, box, rect):
    left, top, right, bottom = rect
    width, height = fitted.width, fitted.height
    # Template pixels belong to disjoint sides of the requested rectangle.
    # Even the largest search window in the return stays outside that rectangle.
    for side, vertical, start, end in (
        ('top', False, 0, top), ('bottom', False, bottom, height),
        ('left', True, 0, left), ('right', True, right, width),
    ):
        length, lo, hi = (height, top, bottom) if vertical else (width, left, right)
        across = min(32, (end - start - 6) // 2)
        along = min(48, max(lo, length - hi), (length - 12) // 2)
        lo, hi = max(lo, along), min(hi, length - along)
        if across < 3 or along < 3 or hi - lo < 8:
            continue
        lo += max(0, hi - lo - 2048) // 2
        hi = min(hi, lo + 2048)
        x, y, w, h = lo, start + across, hi - lo, end - start - 2 * across
        rx, ry = along, across
        if vertical:
            x, y, w, h = y, x, h, w
            rx, ry = ry, rx
        template = _pixels(original, box[0] + x, box[1] + y, w, h)
        if cv2.meanStdDev(template)[1].max() < 4:
            continue
        search = _pixels(fitted, x - rx, y - ry, w + 2 * rx, h + 2 * ry)
        scores = cv2.matchTemplate(search, template, cv2.TM_CCOEFF_NORMED)
        if scores.max() < .78:
            continue
        yield side, scores


def context_alignment(original, fitted, box, rect):
    """Return a sampling offset in fitted pixels, never a transform of the source."""
    matches = list(_evidence(original, fitted, box, rect))
    votes = {}
    result = {'offset': [0, 0], 'evidence': votes, 'reason': 'insufficient_context'}
    if len(matches) < 2:
        return result

    # Pool only the offsets all strips could observe. Two oblique edges can
    # identify a shared displacement even if each is ambiguous in isolation.
    rx = min(scores.shape[1] // 2 for _, scores in matches)
    ry = min(scores.shape[0] // 2 for _, scores in matches)
    common = []
    for _, scores in matches:
        sy, sx = scores.shape[0] // 2, scores.shape[1] // 2
        common.append(scores[sy-ry:sy+ry+1, sx-rx:sx+rx+1])
    joint = np.mean(common, axis=0)
    dx = _peak(joint.max(axis=0)) or 0
    dy = _peak(joint.max(axis=1)) or 0

    # Each moved axis must then be supported by two distinct margins at
    # this joint position. Never extrapolate or invent missing return pixels.
    improved = 0
    conflict = False
    for side, scores in matches:
        sy, sx = scores.shape[0] // 2, scores.shape[1] // 2
        score = scores[sy + dy, sx + dx]
        votes[side] = [_peak(scores[sy + dy, :]), _peak(scores[:, sx + dx])]
        if score < scores.max() - .06:
            conflict = True
        if score > scores[sy, sx] + .04:
            improved += 1
    if conflict:
        return {**result, 'reason': 'conflicting_context'}
    if not (dx or dy):
        if any(sum(pair[i] == 0 for pair in votes.values()) >= 2 for i in (0, 1)):
            result['reason'] = 'no_shift'
        return result
    for axis, delta in enumerate((dx, dy)):
        supporters = [v[axis] for v in votes.values() if v[axis] is not None]
        if delta and sum(abs(value - delta) <= 1 for value in supporters) < 2:
            return result
    if improved < 2:
        return {**result, 'reason': 'weak_improvement'}
    x0, y0, x1, y1 = rect
    if x0 + dx < 0 or y0 + dy < 0 or x1 + dx > fitted.width or y1 + dy > fitted.height:
        return {**result, 'reason': 'incomplete_coverage'}
    return {**result, 'offset': [dx, dy], 'reason': 'translated'}
