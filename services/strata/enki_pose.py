"""ComfyUI extension for Enki Hub. Fixed RGB tensor, no image files or history."""
import asyncio
import hashlib
import os
from pathlib import Path
import sys

import numpy as np
from aiohttp import web
from server import PromptServer

NODE_CLASS_MAPPINGS = {}
ROOT = Path.home() / 'enki-pose-v1'
DIGEST = '1ad4f8d6c2f776a9967db3993c9ca740bc350104f9d37c151dc183fc29a464ad'
_session = None
_busy = asyncio.Lock()


def infer(data):
    global _session
    if _session is None:
        model = (ROOT / 'lightning.onnx').read_bytes()
        if hashlib.sha256(model).hexdigest() != DIGEST:
            raise RuntimeError('MoveNet digest mismatch')
        sys.path.append(str(ROOT / 'libs'))
        import onnxruntime as ort
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        _session = ort.InferenceSession(model, options, providers=['CPUExecutionProvider'])
    tensor = np.frombuffer(data, dtype=np.uint8).reshape(1, 192, 192, 3).astype(np.int32)
    points = _session.run(['output_0'], {'input': tensor})[0][0, 0]
    if points.shape != (17, 3) or not np.isfinite(points).all():
        raise RuntimeError('Unexpected MoveNet output')
    return {'points': np.clip(points[:, [1, 0, 2]], 0, 1).tolist()}


@PromptServer.instance.routes.post('/enki/pose-v1')
async def pose(request):
    allowed = os.environ.get('ENKI_POSE_HUB_IP')
    if not allowed or request.remote != allowed:
        raise web.HTTPForbidden()
    if request.content_length != 192 * 192 * 3 or request.headers.get('Content-Encoding'):
        raise web.HTTPBadRequest()
    if _busy.locked():
        raise web.HTTPTooManyRequests()
    async with _busy:
        data = await asyncio.wait_for(request.read(), 4)
        if len(data) != 192 * 192 * 3:
            raise web.HTTPBadRequest()
        return web.json_response(await asyncio.to_thread(infer, data))
