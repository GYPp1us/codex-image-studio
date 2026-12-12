"""Deterministic edits: the editable subject is never a registration target."""
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

import image_runtime as imaging
from local_edit import _context_preview, _fit_vips, _sample_origin, compose, prepare


class LocalAlignmentTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.folder = Path(directory.name)
        self.region = dict(x=97, y=75, width=190, height=138)
        self.image = Image.new('RGB', (384, 288), 'white')

    def apply(self, image, edit, shift=(0, 0), region=None, scale=1):
        region = region or self.region
        source = self.folder / 'source.png'
        redraw = self.folder / 'redraw.png'
        result = self.folder / 'result.png'
        image.save(source)
        _, references, _ = prepare(source, self.folder, region, '修饰主体')
        with Image.open(references[0]) as reference:
            patch = reference.copy()
        edit(patch)
        shifted = Image.new(patch.mode, patch.size, 'white')
        shifted.paste(patch, shift)
        if scale != 1:
            shifted = shifted.resize((scale * patch.width, scale * patch.height), Image.Resampling.NEAREST)
        shifted.save(redraw)
        metrics = {}
        compose(source, redraw, region, result, diagnostics=metrics)
        with Image.open(result) as output:
            self.assertEqual(output.size, image.size)
            actual = np.array(output)
        x, y, w, h = [region[k] for k in ('x', 'y', 'width', 'height')]
        outside = np.ones(actual.shape[:2], dtype=bool)
        outside[y:y+h, x:x+w] = False
        np.testing.assert_array_equal(actual[outside], np.asarray(image)[outside])
        return actual, metrics

    def test_vertical_line_recovers_x_without_guessing_y_and_keeps_retouch(self):
        ImageDraw.Draw(self.image).line((167, 0, 167, 287), fill='black', width=3)
        actual, info = self.apply(self.image, lambda p: None, (12, 0))
        self.assertEqual(info['offset'], [12, 0])
        np.testing.assert_array_equal(actual, self.image)

        def edit(patch):
            ImageDraw.Draw(patch).rectangle((140, 62, 180, 90), fill='teal')
        target, _ = self.apply(self.image, edit)
        actual, info = self.apply(self.image, edit, (12, 0))
        np.testing.assert_array_equal(actual, target)
        np.testing.assert_array_equal(actual[112, 221], [0, 128, 128])

    def test_offset_is_measured_after_fitting_a_larger_return(self):
        ImageDraw.Draw(self.image).line((0, 140, 383, 140), fill='black', width=3)
        target, _ = self.apply(self.image, lambda p: None, scale=2)
        actual, info = self.apply(self.image, lambda p: None, (0, -9), scale=2)
        self.assertEqual(info['offset'], [0, -9])
        np.testing.assert_array_equal(actual, target)

    def test_large_preview_measures_drift_relative_to_an_unshifted_round_trip(self):
        # A 2x reduction and enlargement introduces its own sampling phase.
        # Returning the preview unchanged must not turn that phase into drift.
        VipsImage = imaging.pyvips.Image
        base = VipsImage.black(3200, 480).new_from_image([235, 237, 242, 191])
        line = VipsImage.black(9, 480).new_from_image([17, 20, 35, 215])
        source = base.insert(line, 1398, 0).copy(interpretation='srgb')
        box = (0, 0, 3200, 480)
        region = dict(x=128, y=128, width=2944, height=224)
        preview = _context_preview(source, box).copy_memory()
        for image, ratio in [(preview, 2), (source, 1)]:
            for dx in (0, 6):
                with self.subTest(width=image.width, shift=dx):
                    w, h = image.width, image.height
                    moved = image.embed(dx, 0, w + dx, h, extend='copy').crop(0, 0, w, h)
                    fitted = _fit_vips(moved, 3200, 480)
                    origin = _sample_origin(source, fitted, box, region, None, None,
                                            returned_size=(w, h))
                    self.assertEqual(origin, (128 + ratio * dx, 128))

    def test_two_axis_motion_and_large_intentional_change_with_alpha(self):
        rng = np.random.default_rng(440)
        a = rng.integers(0, 256, (288, 384, 4), dtype=np.uint8)
        image = Image.fromarray(a)

        def replace_subject(patch):
            ImageDraw.Draw(patch).ellipse((34, 33, 220, 166), fill=(5, 141, 90, 181))
        target, _ = self.apply(image, replace_subject)
        for shift in [(0, 0), (-11, 7), (8, -12)]:
            with self.subTest(shift=shift):
                actual, info = self.apply(image, replace_subject, shift)
                self.assertEqual(info['offset'], list(shift))
                np.testing.assert_array_equal(actual, target)
                np.testing.assert_array_equal(actual[136, 181], [5, 141, 90, 181])

    def test_fixed_margins_do_not_undo_an_interior_contour_move(self):
        ImageDraw.Draw(self.image).line((167, 0, 167, 287), fill='black', width=3)

        def move_inside(patch):
            box = (32, 32, 222, 170)
            moved = Image.new('RGB', (190, 138), 'white')
            moved.paste(patch.crop(box), (12, 0))
            patch.paste(moved, box)

        actual, info = self.apply(self.image, move_inside)
        self.assertEqual(info['offset'], [0, 0])
        self.assertEqual(info['reason'], 'no_shift')
        np.testing.assert_array_equal(actual[74, 167], [0, 0, 0])
        np.testing.assert_array_equal(actual[92, 179], [0, 0, 0])
        np.testing.assert_array_equal(actual[92, 167], [255, 255, 255])

    def test_subject_motion_alone_must_survive_even_without_context_texture(self):
        texture = np.random.default_rng(42).integers(0, 256, (100, 164, 3), dtype=np.uint8)
        self.image.paste(Image.fromarray(texture), (106, 91))
        actual, info = self.apply(self.image, lambda p: None, (6, 0))
        self.assertEqual(info['reason'], 'insufficient_context')
        np.testing.assert_array_equal(actual[91:191, 112:276], texture)

    def test_repeated_edges_invisible_rgb_and_one_sided_evidence_do_not_vote(self):
        a = np.full((288, 384, 3), 255, dtype=np.uint8)
        a[:, ::12] = 0
        hidden = np.random.default_rng(6).integers(0, 256, (288, 384, 4), dtype=np.uint8)
        hidden[:, :, 3] = 0
        ImageDraw.Draw(self.image).line((167, 0, 167, 174), fill='black', width=3)
        for image in [Image.fromarray(a), Image.fromarray(hidden), self.image]:
            with self.subTest(mode=image.mode):
                _, info = self.apply(image, lambda p: None, (4, 0))
                self.assertEqual(info['offset'], [0, 0])

    def test_opposing_margins_disagree_and_do_not_warp_the_subject(self):
        ImageDraw.Draw(self.image).line((167, 0, 167, 287), fill='black', width=3)

        def deform(patch):
            top = patch.crop((0, 0, patch.width, 32))
            patch.paste('white', (0, 0, patch.width, 32))
            patch.paste(top, (9, 0))
        actual, info = self.apply(self.image, deform)
        self.assertEqual(info['offset'], [0, 0])
        np.testing.assert_array_equal(actual, self.image)

    def test_an_offset_needing_pixels_outside_the_return_is_rejected(self):
        ImageDraw.Draw(self.image).line((167, 0, 167, 287), fill='black', width=3)
        region = {**self.region, 'x': 0, 'width': 240}
        _, info = self.apply(self.image, lambda p: None, (-8, 0), region)
        self.assertEqual(info['reason'], 'incomplete_coverage')
        self.assertEqual(info['offset'], [0, 0])
        actual, info = self.apply(self.image, lambda p: None, (8, 0), region)
        self.assertEqual(info['offset'], [8, 0])
        np.testing.assert_array_equal(actual, self.image)

    def test_full_canvas_edit_remains_possible_without_any_border(self):
        _, info = self.apply(self.image, lambda p: None, region=dict(x=0, y=0, width=384, height=288))
        self.assertEqual(info['reason'], 'insufficient_context')
