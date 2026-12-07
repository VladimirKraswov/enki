#!/usr/bin/env python3
"""Companion MCP tools for FreeCAD inspection.

This server is deliberately separate from the upstream freecad-mcp server.
It exposes the tested enki_cad helper over stdio as ordinary MCP tools, so a
model does not have to write Python for routine measurements.

It still talks to the official FreeCAD addon XML-RPC endpoint (9875); the
upstream MCP server remains responsible for modelling tools and execution.
"""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
from typing import Any

from freecad_mcp.freecad_client import FreeCADConnection
from mcp.server.mcpserver import MCPServer
from mcp.server.mcpserver.exceptions import ToolError

SERVER_VERSION = "1.1"
HELPER_VERSION = "1.2"
ADDON_VERSION = "0.1.31"
PROTOCOL_VERSION = 1
HOST = os.environ.get("FREECAD_MCP_HOST", "127.0.0.1")
PORT = int(os.environ.get("FREECAD_MCP_PORT", "9875"))
TOKEN = os.environ.get("FREECAD_MCP_TOKEN", "").strip() or None
JSON_MARKER = "__ENKI_CAD_JSON__"
ERROR_MARKER = "__ENKI_CAD_ERROR__"

mcp = MCPServer(
    name="freecad-inspect",
    version=SERVER_VERSION,
    instructions=(
        "Inspection, explicit backup and explicit save for the local FreeCAD addon. "
        "Use mesh_freecad_inspect_* for compact measurements, then the main freecad MCP "
        "for modelling. A file must be open or passed by path."
    ),
)


class FreeCADRPC:
    def __init__(self) -> None:
        # Reuse the official client: it implements the addon protocol,
        # optional Bearer token and socket timeout derived from execute_code.
        if HOST not in {"127.0.0.1", "localhost", "::1"}:
            raise ToolError("FreeCAD Inspector requires a loopback RPC endpoint.")
        self.connection = FreeCADConnection(host=HOST, port=PORT, token=TOKEN, timeout=8)

    def status(self) -> dict[str, Any]:
        try:
            reply = self.connection.get_rpc_status()
        except Exception as exc:
            raise ToolError("Cannot check FreeCAD RPC. Start the addon in FreeCAD and verify local RPC settings.") from exc
        if not isinstance(reply, dict) or reply.get("success") is not True:
            raise ToolError("FreeCAD RPC did not confirm readiness.")
        addon, protocol = reply.get("addon_version"), reply.get("protocol_version")
        return {"addon_version": addon, "protocol_version": protocol,
                "compatible": addon == ADDON_VERSION and protocol == PROTOCOL_VERSION}

    def execute(self, code: str, timeout: float = 30.0) -> dict[str, Any]:
        if not self.status()["compatible"]:
            raise ToolError(f"Inspector requires FreeCAD addon {ADDON_VERSION}, protocol {PROTOCOL_VERSION}; use rpc_status to check.")
        try:
            result = self.connection.execute_code(code, timeout=timeout)
        except Exception as exc:
            raise ToolError("FreeCAD execution was not confirmed. Check RPC and document state before retrying.") from exc
        if not isinstance(result, dict):
            raise ToolError("FreeCAD addon returned an unexpected response.")
        if result.get("success") is not True:
            raise ToolError("FreeCAD did not complete the operation: " + str(result.get("message") or result.get("error") or "unknown error")[:500])
        return result

    def helper(self, expression: str, timeout: float = 30.0) -> Any:
        code = (
            "import importlib, json, os, sys, FreeCAD\n"
            "try:\n"
            "    folder = FreeCAD.getUserMacroDir(True)\n"
            "    if folder not in sys.path: sys.path.insert(0, folder)\n"
            "    import enki_cad\n"
            "    if os.path.realpath(enki_cad.__file__) != os.path.realpath(os.path.join(folder, 'enki_cad.py')): raise RuntimeError('Unexpected enki_cad module location.')\n"
            f"    if getattr(enki_cad, '__version__', None) != {HELPER_VERSION!r}: importlib.reload(enki_cad)\n"
            f"    if getattr(enki_cad, '__version__', None) != {HELPER_VERSION!r}: raise RuntimeError('Install enki_cad {HELPER_VERSION} in the FreeCAD macro folder.')\n"
            "    value = " + expression + "\n"
            "    print('" + JSON_MARKER + "' + json.dumps(value, ensure_ascii=False))\n"
            "except Exception as exc:\n"
            "    print('" + ERROR_MARKER + "' + repr(exc))\n"
        )
        result = self.execute(code, timeout=timeout)
        text = str(result.get("message") or "")
        for line in text.splitlines():
            # The addon prefixes the first stdout line with "Output: ".
            line = line.removeprefix("Output: ")
            if line.startswith(ERROR_MARKER):
                raise ToolError(line[len(ERROR_MARKER):].strip()[:1000])
            if line.startswith(JSON_MARKER):
                try:
                    return json.loads(line[len(JSON_MARKER):])
                except ValueError as exc:
                    raise ToolError("Invalid helper JSON: %s" % exc) from exc
        raise ToolError("FreeCAD helper produced no result.")


def _quote(value: str) -> str:
    return repr(value)


@mcp.tool()
def rpc_status() -> dict[str, Any]:
    """Check the local FreeCAD addon's readiness and protocol without executing CAD code."""
    return FreeCADRPC().status()


@mcp.tool()
def inspect_document(path: str = "", doc_name: str = "", include_objects: bool = False) -> dict[str, Any]:
    """Inspect a FreeCAD document compactly.

    Pass an absolute .FCStd path to open it, or doc_name for an already open
    document. Returns only real solid parts by default.
    """
    if path and doc_name:
        raise ToolError("Pass either path or doc_name, not both.")
    if path:
        target = Path(path)
        if not target.is_absolute() or target.suffix.lower() != ".fcstd" or not target.is_file():
            raise ToolError("Pass an existing absolute .FCStd file path.")
        expression = f"enki_cad.open_document({_quote(path)}, include_objects={include_objects!r})"
    else:
        expression = f"enki_cad.document_info({doc_name or None!r}, include_objects={include_objects!r})"
    return FreeCADRPC().helper(expression)


@mcp.tool()
def fit_report(doc_name: str = "", body_name: str = "Body", lid_name: str = "Lid") -> dict[str, Any]:
    """Measure lid/body Z overlap, lip depth, common volume and validity.

    This is read-only. common_reliable is false when either shape is invalid;
    do not treat common as proof of a real collision in that case.
    """
    expression = (
        "enki_cad.fit_report(%s, %s, %s)"
        % (_quote(doc_name) if doc_name.strip() else "None", _quote(body_name), _quote(lid_name))
    )
    return FreeCADRPC().helper(expression)


@mcp.tool()
def vertex_extents(doc_name: str, obj_name: str, z_min: float | None = None,
                   z_max: float | None = None) -> dict[str, Any]:
    """Return vertex extents of an object, optionally restricted to a Z band.

    Useful for checking an inner lip where boolean common on an invalid body
    is not trustworthy.
    """
    if any(value is not None and not math.isfinite(value) for value in (z_min, z_max)):
        raise ToolError("Z limits must be finite.")
    if z_min is not None and z_max is not None and z_min > z_max:
        raise ToolError("z_min must not exceed z_max.")
    expr = (
        "enki_cad.vertex_extents(enki_cad.document(%s).getObject(%s), %s, %s)"
        % (_quote(doc_name), _quote(obj_name), repr(z_min), repr(z_max))
    )
    return FreeCADRPC().helper(expr)


@mcp.tool()
def backup_document(doc_name: str) -> dict[str, Any]:
    """Create a non-overwriting copy of an explicitly named document's current file."""
    if not doc_name.strip():
        raise ToolError("Pass the exact open document name.")
    return FreeCADRPC().helper(f"enki_cad.backup_document({_quote(doc_name)})")


@mcp.tool()
def save_document(doc_name: str) -> dict[str, Any]:
    """Save an explicitly named document to its existing FileName and verify the file."""
    if not doc_name.strip():
        raise ToolError("Pass the exact open document name.")
    return FreeCADRPC().helper(f"enki_cad.save_document({_quote(doc_name)})")


@mcp.tool()
def file_info(path: str) -> dict[str, Any]:
    """Return whether a CAD file exists, its size and modification time."""
    target = Path(path).expanduser().resolve()
    if not target.exists():
        return {"path": str(target), "exists": False}
    stat = target.stat()
    return {
        "path": str(target),
        "exists": True,
        "size": stat.st_size,
        "mtime": __import__("datetime").datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds"),
    }


if __name__ == "__main__":
    mcp.run(transport="stdio")
