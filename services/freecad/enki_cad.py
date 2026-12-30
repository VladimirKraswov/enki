"""Small, deliberately boring FreeCAD inspection helpers for Enki.

Loaded inside FreeCAD's own Python through the MCP execute_code tool:

    import sys, FreeCAD
    sys.path.insert(0, FreeCAD.getUserMacroDir(True))
    import enki_cad

The module never guesses undocumented FreeCAD APIs. It uses the stable
document and Shape surface that FreeCAD 1.1 exposes.
"""
from __future__ import annotations

import json
import os
import shutil
from datetime import datetime
from typing import Any

__version__ = "1.3"


def _freecad():
    import FreeCAD  # imported lazily so the module can be syntax-checked
    return FreeCAD


def version() -> str:
    """Return the running FreeCAD version without relying on FreeCAD.version."""
    FreeCAD = _freecad()
    try:
        value = FreeCAD.Version()
        if isinstance(value, (list, tuple)) and value:
            return ".".join(str(item) for item in value[:3])
        return str(value)
    except Exception:
        return "unknown"


def document(name: Any = None):
    """Return a document by name, document object, or the active document."""
    FreeCAD = _freecad()
    if name is not None and hasattr(name, "Objects") and hasattr(name, "Name"):
        return name
    if name:
        doc = FreeCAD.getDocument(str(name))
        if doc is None:
            raise RuntimeError("Документ не найден: %s" % name)
        return doc
    doc = FreeCAD.ActiveDocument
    if doc is None:
        raise RuntimeError("Нет активного документа; передайте имя или откройте файл.")
    return doc


def document_names() -> list[str]:
    FreeCAD = _freecad()
    # listDocuments() is the FreeCAD 1.1 API; getDocumentList() is not.
    return sorted(d.Name for d in FreeCAD.listDocuments().values())


def object_info(obj: Any) -> dict[str, Any]:
    value: dict[str, Any] = {
        "name": getattr(obj, "Name", ""),
        "label": getattr(obj, "Label", ""),
        "type": getattr(obj, "TypeId", ""),
    }
    shape = getattr(obj, "Shape", None)
    if shape is None:
        return value
    try:
        bb = shape.BoundBox
        value.update({
            "valid": bool(shape.isValid()),
            "volume": round(float(shape.Volume), 3),
            "bound_box": {
                "min": [round(float(bb.XMin), 3), round(float(bb.YMin), 3), round(float(bb.ZMin), 3)],
                "max": [round(float(bb.XMax), 3), round(float(bb.YMax), 3), round(float(bb.ZMax), 3)],
                "size": [round(float(bb.XLength), 3), round(float(bb.YLength), 3), round(float(bb.ZLength), 3)],
            },
            "faces": len(shape.Faces),
            "edges": len(shape.Edges),
            "solids": len(shape.Solids),
        })
    except Exception as exc:
        value["shape_error"] = str(exc)[:500]
    return value


def document_info(name: Any = None, include_objects: bool = False) -> dict[str, Any]:
    """Compact document summary.

    Only top-level solid parts are returned by default. Axes, planes and
    sketches have Shape-like attributes but are not useful model dimensions.
    Set include_objects=True only when the object tree itself is needed.
    """
    doc = document(name)
    info = {
        "name": doc.Name,
        "file": getattr(doc, "FileName", "") or "",
        "version": version(),
        "objects_count": len(doc.Objects),
    }
    if include_objects:
        info["objects"] = [
            {"name": o.Name, "label": o.Label, "type": o.TypeId}
            for o in doc.Objects
        ]
    info["parts"] = [
        object_info(o) for o in doc.Objects
        if hasattr(o, "Shape") and (
            o.TypeId in ("PartDesign::Body", "Part::Feature", "App::Part")
            or (o.TypeId.startswith("Part::") and len(o.Shape.Solids) > 0)
        )
    ]
    return info


def open_document(path: str, include_objects: bool = False) -> dict[str, Any]:
    FreeCAD = _freecad()
    target = os.path.realpath(path)
    for doc in FreeCAD.listDocuments().values():
        if doc.FileName and os.path.realpath(doc.FileName) == target:
            return document_info(doc, include_objects=include_objects)
    doc = FreeCAD.openDocument(target)
    return document_info(doc, include_objects=include_objects)


def file_info(path: str) -> dict[str, Any]:
    absolute = os.path.abspath(path)
    if not os.path.exists(absolute):
        return {"path": absolute, "exists": False}
    stat = os.stat(absolute)
    return {
        "path": absolute,
        "exists": True,
        "size": stat.st_size,
        "mtime": datetime.fromtimestamp(stat.st_mtime).isoformat(timespec="seconds"),
    }


def backup_document(name: Any = None) -> dict[str, Any]:
    """Copy the current file next to itself; never overwrite an existing backup."""
    doc = document(name)
    source = getattr(doc, "FileName", "") or ""
    if not source or not os.path.isfile(source):
        raise RuntimeError("У документа нет существующего FileName для backup.")
    stem, ext = os.path.splitext(source)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    for serial in range(1000):
        suffix = f"-{serial}" if serial else ""
        target = f"{stem}.enki-backup-{stamp}{suffix}{ext or '.FCStd'}"
        with open(source, "rb") as original:
            try:
                copy = open(target, "xb")
            except FileExistsError:
                continue
            try:
                with copy:
                    shutil.copyfileobj(original, copy)
                shutil.copystat(source, target)
            except BaseException:
                os.unlink(target)
                raise
        break
    else:
        raise RuntimeError("Не удалось зарезервировать имя резервной копии.")
    return {"source": source, "backup": target, **file_info(target)}


def save_document(name: Any = None) -> dict[str, Any]:
    doc = document(name)
    if not getattr(doc, "FileName", ""):
        raise RuntimeError("У документа нет FileName; используйте save_as.")
    result = doc.save()
    info = file_info(doc.FileName)
    if result is False or not info.get("size"):
        raise RuntimeError("FreeCAD не подтвердил сохранение файла.")
    return {"name": doc.Name, "file": doc.FileName, "saved": True, **info}


def save_as(name: Any, path: str, overwrite: bool = False) -> dict[str, Any]:
    """Save a copy under a new name; refuses to overwrite by default."""
    target = os.path.abspath(path)
    if os.path.exists(target) and not overwrite:
        raise RuntimeError("Файл уже существует; передайте overwrite=True только осознанно.")
    doc = document(name)
    doc.saveAs(target)
    return {"name": doc.Name, "file": target, "saved": True, **file_info(target)}


def vertex_extents(obj: Any, z_min: float | None = None,
                   z_max: float | None = None) -> dict[str, Any]:
    """Bounding extents of vertices in an optional Z band.

    Useful for checking an inner lip without relying on an invalid Body boolean.
    """
    points = []
    for vertex in obj.Shape.Vertexes:
        point = vertex.Point
        if z_min is not None and point.z < z_min:
            continue
        if z_max is not None and point.z > z_max:
            continue
        points.append(point)
    if not points:
        return {"count": 0}
    return {
        "count": len(points),
        "x": [round(min(p.x for p in points), 3), round(max(p.x for p in points), 3)],
        "y": [round(min(p.y for p in points), 3), round(max(p.y for p in points), 3)],
        "z": [round(min(p.z for p in points), 3), round(max(p.z for p in points), 3)],
    }


def fit_report(name: Any = None, body_name: str = "Body",
               lid_name: str = "Lid") -> dict[str, Any]:
    """Compare a lid with its body without claiming a boolean is authoritative."""
    doc = document(name)
    body = doc.getObject(body_name)
    lid = doc.getObject(lid_name)
    if body is None or lid is None:
        raise RuntimeError("Нужны объекты Body и Lid; передайте их имена.")
    binfo = object_info(body)
    linfo = object_info(lid)
    if "bound_box" not in binfo or "bound_box" not in linfo:
        raise RuntimeError("У Body или Lid нет измеряемой формы.")
    body_top = binfo["bound_box"]["max"][2]
    lid_bottom = linfo["bound_box"]["min"][2]
    common = None
    common_error = None
    if not (binfo.get("valid") and linfo.get("valid")):
        common_error = "Boolean common skipped: Body or Lid is invalid."
    else:
        try:
            result = lid.Shape.common(body.Shape)
            if not result.isNull() and not result.isValid():
                raise RuntimeError("Boolean common returned an invalid shape.")
            common = 0.0 if result.isNull() else round(float(result.Volume), 3)
        except Exception as exc:
            common_error = str(exc)[:300]
    lip_depth = round(max(0.0, body_top - lid_bottom), 3)
    return {
        "document": doc.Name,
        "body": binfo,
        "lid": linfo,
        "body_top_z": body_top,
        "lid_bottom_z": lid_bottom,
        "lip_depth_mm": lip_depth,
        "lip_below_body_top": lid_bottom < body_top,
        "common_volume": common,
        "common_error": common_error,
        "common_reliable": common is not None and common_error is None,
        "note": "Lip depth is a Z measurement; common is only supporting evidence.",
    }


def check_solid(name, obj_name, xyz_mm, tolerance_mm, solids=1):
    """Inspect without recomputing or changing a user document."""
    import math
    if (len(xyz_mm) != 3 or solids < 1 or not all(math.isfinite(v) and v > 0
            for v in [*xyz_mm, tolerance_mm])):
        raise ValueError('Invalid shape requirements')
    obj = document(name).getObject(obj_name)
    shape = getattr(obj, 'Shape', None)
    if shape is None or shape.isNull():
        return {'ok': False, 'reason': 'missing or null shape'}
    state = list(obj.State)
    if not shape.isValid():
        return {'ok': False, 'reason': 'invalid shape', 'state': state}
    box = shape.BoundBox
    actual = [box.XLength, box.YLength, box.ZLength]
    errors = [abs(a-b) for a, b in zip(actual, xyz_mm)]
    count = len(shape.Solids)
    volume = shape.Volume
    return dict(ok=all(e <= tolerance_mm for e in errors) and count == solids and
                math.isfinite(volume) and volume > 0 and not {'Invalid','Touched','Error','Recompute'} & set(state),
                state=state, xyz_mm=actual, errors_mm=errors, solids=count,
                volume_mm3=volume, area_mm2=shape.Area)


def json_report(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2)
