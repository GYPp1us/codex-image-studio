"""Shared value domains for generation defaults, requests and pinned settings."""
from typing import Literal, get_args

AspectRatio = Literal['1:1', '3:2', '2:3', '4:3', '3:4', '4:5', '5:4', '16:9', '9:16', '21:9', 'auto']
ImageSize = Literal['auto', '1024', '2048', '4096']
UpscaleFactor = Literal[0, 4, 16, 64]

CORE_RATIOS = ('1:1', '3:2', '2:3', '16:9', '9:16', 'auto')
ALL_RATIOS = get_args(AspectRatio)
ALL_SIZES = get_args(ImageSize)
ALL_QUALITIES = ('auto', 'low', 'medium', 'high', 'xhigh', 'max')
