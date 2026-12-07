"""Opt-in local FreeCAD smoke: writes only a temporary FCStd and its backups."""
import asyncio
import os
import sys
import tempfile
import uuid
from pathlib import Path

from freecad_mcp.freecad_client import FreeCADConnection
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def run():
    env = {key: os.environ[key] for key in ('FREECAD_MCP_HOST', 'FREECAD_MCP_PORT', 'FREECAD_MCP_TOKEN') if key in os.environ}
    host = env.get('FREECAD_MCP_HOST', '127.0.0.1')
    assert host in {'127.0.0.1', 'localhost', '::1'}
    rpc = FreeCADConnection(host=host, port=int(env.get('FREECAD_MCP_PORT', '9875')), token=env.get('FREECAD_MCP_TOKEN'), timeout=10)
    with tempfile.TemporaryDirectory(prefix='enki-freecad-') as folder:
        path = str(Path(folder) / "fixture's space.FCStd")
        name = 'EnkiMcpSmoke' + uuid.uuid4().hex[:12]
        code = f'''import FreeCAD, Part
smoke_doc = FreeCAD.newDocument({name!r})
for part_name, z in [('Body', 0), ('Lid', 2)]:
    smoke_part = smoke_doc.addObject('Part::Feature', part_name)
    smoke_part.Shape = Part.makeBox(2, 2, 3, FreeCAD.Vector(0, 0, z))
smoke_doc.recompute()
smoke_doc.saveAs({path!r})
FreeCAD.closeDocument(smoke_doc.Name)
'''
        existing = rpc.execute_code('print(sorted(FreeCAD.listDocuments()))', timeout=8)
        try:
            created = rpc.execute_code(code, timeout=8)
            assert created.get('success') and Path(path).stat().st_size > 0, created
            server = sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).resolve().parents[1] / 'server.py')
            async with stdio_client(StdioServerParameters(command=sys.executable, args=[server], env=env)) as (reader, writer):
                async with ClientSession(reader, writer, read_timeout_seconds=18) as client:
                    await client.initialize()
                    async def call(tool, **args):
                        reply = await client.call_tool(tool, args)
                        assert not reply.is_error, reply
                        return reply.structured_content
                    tools = {tool.name for tool in (await client.list_tools()).tools}
                    if 'rpc_status' in tools:
                        assert (await call('rpc_status'))['compatible']
                    compact = await call('inspect_document', path=path)
                    assert 'objects' not in compact and len(compact['parts']) == 2
                    detail = await call('inspect_document', path=path, include_objects=True)
                    assert detail['name'] == compact['name'] and {v['name'] for v in detail.get('objects', [])} == {'Body', 'Lid'}, 'explicit path dropped include_objects or reopened a duplicate'
                    invalid = await client.call_tool('inspect_document', {'path': path, 'doc_name': detail['name']})
                    assert invalid.is_error and 'not both' in invalid.content[0].text, invalid
                    denied = await client.call_tool('save_document', {'doc_name': ' '})
                    assert denied.is_error and 'exact open document name' in denied.content[0].text, denied
                    fit = await call('fit_report', doc_name=detail['name'])
                    assert fit['common_reliable'] and fit['common_volume'] == 4.0 and fit['lip_depth_mm'] == 1.0, fit
                    a = await call('backup_document', doc_name=detail['name'])
                    b = await call('backup_document', doc_name=detail['name'])
                    assert a['backup'] != b['backup'] and Path(a['backup']).read_bytes() == Path(path).read_bytes() == Path(b['backup']).read_bytes()
                    assert (await call('save_document', doc_name=detail['name']))['saved']
        finally:
            cleanup = rpc.execute_code(f'''import FreeCAD
for smoke_cleanup_doc in list(FreeCAD.listDocuments().values()):
    if smoke_cleanup_doc.Name == {name!r} or smoke_cleanup_doc.FileName == {path!r}:
        FreeCAD.closeDocument(smoke_cleanup_doc.Name)
print(sorted(FreeCAD.listDocuments()))
''', timeout=8)
            assert cleanup.get('success'), cleanup
            assert cleanup.get('message') == existing.get('message'), 'open document set changed'
        print('FreeCAD MCP: detailed/compact inspection, fit, two backups, save and cleanup verified')


if __name__ == '__main__':
    asyncio.run(run())
