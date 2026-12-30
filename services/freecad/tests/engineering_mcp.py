"""Opt-in end-to-end, temporary history, no GPU server or user documents."""
import asyncio
import os
import sys
import tempfile
from pathlib import Path
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def test():
    with tempfile.TemporaryDirectory() as home:
        if len(sys.argv)>2:
            folder=Path(home)/'.local/share/enki/integrations'
            folder.mkdir(parents=True)
            (folder/'cad-vision').symlink_to(Path.home()/'.local/share/enki/integrations/cad-vision')
        server=StdioServerParameters(command=sys.executable,args=[sys.argv[1]],env={'HOME':home,'PATH':os.environ['PATH']})
        async with stdio_client(server) as io:
            async with ClientSession(*io,read_timeout_seconds=110) as client:
                await client.initialize()
                async def call(name,**args):
                    result=await client.call_tool(name,args)
                    assert not result.is_error,result.content
                    return result.structured_content
                if len(sys.argv)>2:
                    result=await call('review_drawing',path=str(Path(sys.argv[2]).resolve()))
                    print(result['untrusted_observations'][:380]);assert not result['measurement']
                    assert all(n in result['untrusted_observations'] for n in ('K73','86','43','6'))
                def part(kind,size,parent,offset,joint='fixed',travel=0,local=(0,0,0)):
                    return dict(kind=kind,size=size,parent=parent,offset=offset,joint=joint,travel=travel,local=list(local))
                parts=[part('pin',[8,30],-1,[0,0,0]),part('608',[],0,[0,0,1]),
                       part('ring',[22,38,7],1,[0,0,0],'rotate',90),part('box',[40,8,5],2,[19,0,0],local=[20,0,0]),
                       part('pin',[4,12],3,[36,0,5],'slide',8)]
                motion=await call('mechanism_assembly',parts=parts,steps=6)
                assert motion['contacts']==[[0,1],[1,2],[2,3],[3,4]] and motion['samples']==7
                collision=await client.call_tool('mechanism_assembly',dict(parts=parts+[part('pin',[3,8],0,[28,28,0])],steps=6))
                assert collision.is_error and 'Interference' in collision.content[0].text,collision.content
                assert (await call('repair_history'))['examples']==[]
                cfg=dict(bearing='608',screw='M4',radius_mm=30,post_distance_mm=41,post_radius_mm=4,tool_diameter_mm=16,angle_deg=0)
                result=await call('crank_assembly',**cfg)
                assert result['repaired'] and not result['revalidated_hint'] and len(result['poses'])==12
                assert (await call('crank_assembly',**cfg))['revalidated_hint']
                rejected=await client.call_tool('crank_assembly',{**cfg,'post_distance_mm':34})
                assert rejected.is_error and 'intersects swept rotor' in rejected.content[0].text
                assert len((await call('repair_history'))['examples'])==1
                assert (await call('duct_cfd',width_mm=10,height_mm=10,length_mm=500,pressure_drop_pa=1,viscosity_pa_s=.000018,density_kg_m3=1.2))['relative_error']<.001
                print('PASS: verified correction, replay, interference refusal, CFD')


if __name__=='__main__':asyncio.run(test())
