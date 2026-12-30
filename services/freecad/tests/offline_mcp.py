"""Exercise installed stdio MCP without touching FreeCAD GUI, files or documents."""
import asyncio
import sys
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def main():
    async with stdio_client(StdioServerParameters(command=sys.executable,args=[sys.argv[1]])) as streams:
        async with ClientSession(*streams,read_timeout_seconds=8) as client:
            await client.initialize()
            tools={t.name for t in (await client.list_tools()).tools}
            assert {'check_solid','cad_search','limit_fit','flange_check','inspect_document','backup_document'} <= tools
            for name, args, marker in [
                ('cad_search',dict(query='подшипник вал'),'mechanics/fits'),
                ('flange_check',dict(width=120,pitch=105,opening=110,hole=4,min_web=2),'52.5'),
                ('limit_fit',dict(hole_min=5,hole_max=6,shaft_min=3,shaft_max=4),'clearance')]:
                result=await client.call_tool(name,args)
                assert not result.is_error and marker in str(result.content),name
            assert (await client.call_tool('check_solid',dict(doc_name='',obj_name='A',xyz_mm=[1,2],tolerance_mm=0.1))).is_error
            assert {'build_flange','engineer_part'} <= tools
            assert (await client.call_tool('engineer_part',dict(family='sleeve',mm={'diameter':10}))).is_error
            plan=await client.call_tool('engineer_part',dict(family='sleeve',mm=dict(diameter=20,height=12,bore=8)))
            assert not plan.is_error and 'plan' in str(plan.content) and 'verified_geometry' not in str(plan.content)
            if '--build' in sys.argv:
                design=await client.call_tool('engineer_part',dict(family='sleeve',mm=dict(diameter=20,height=12,bore=8),build=True))
                assert not design.is_error and 'verified_geometry' in str(design.content),design.content
                args=dict(side=120,height=4,pitch=105,bore=4,opening=110)
                result=await client.call_tool('build_flange',args)
                assert not result.is_error and 'STEP import' in str(result.content),result.content
                assert (await client.call_tool('build_flange',{**args,'pitch':119})).is_error
            print('MCP stdio OK:',len(tools),'tools')


if __name__=='__main__':
    asyncio.run(main())
