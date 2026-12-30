"""Single-GPU ownership manager. Local API, serialized transitions, no job cancellation."""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import subprocess
from pathlib import Path
import threading
import time
import urllib.request
import urllib.error

LLM='http://127.0.0.1:8080'
IMAGE='http://127.0.0.1:8188'
API='http://127.0.0.1:8090'
LOCK=threading.Lock()
IMAGE_OWNER=Path('/run/gpu-switch/image-owner')


def call(url, body=None, timeout=10):
    req=urllib.request.Request(url, data=None if body is None else json.dumps(body).encode(), headers={'Content-Type':'application/json'})
    try:
        with urllib.request.urlopen(req,timeout=timeout) as r: return json.load(r)
    except urllib.error.HTTPError as e:
        raise RuntimeError(f'{url}: HTTP {e.code}: {e.read(2048).decode(errors="replace")}') from e


def gpu():
    used,total=map(int,subprocess.check_output(['nvidia-smi','--query-gpu=memory.used,memory.total','--format=csv,noheader,nounits'],text=True,timeout=8).strip().split(','))
    return {'used_mib':used,'total_mib':total}


def ram():
    with open('/proc/meminfo') as f:
        m={x.split(':')[0]:int(x.split()[1])//1024 for x in f if x.startswith(('MemTotal:','MemAvailable:'))}
    return {'total_mib':m['MemTotal'],'available_mib':m['MemAvailable']}


def stopped():
    return subprocess.check_output(['systemctl','show','lapilli.service','-p','ActiveState','--value'],text=True,timeout=5).strip() in ('inactive','failed')


CAD_API = 'http://127.0.0.1:8082'
CAD_UNIT = 'enki-cad.service'


def cad_running():
    state = subprocess.check_output(['systemctl','show',CAD_UNIT,'-p','ActiveState','--value'],
                                    text=True,timeout=5).strip()
    return state not in ('inactive','failed')


def cad_control(action):
    subprocess.run(['sudo','-n','/usr/bin/systemctl',action,CAD_UNIT],check=True,timeout=60)


def status():
    s = base_status()
    if cad_running():
        s['mode'] = 'safe/transition'
        # Cached properties and model list do not wake an idle llama-server.
        if s['llm_asleep'] and not s['image']['open']:
            props = call(CAD_API+'/props',timeout=2)
            if props.get('is_sleeping') is True:
                s['mode'] = 'cad-idle'
            elif (props.get('is_sleeping') is False and
                  call(CAD_API+'/v1/models',timeout=2)['data'][0]['id']=='cad-engineer'):
                s['mode'] = 'cad'
    return s


def base_status():
    gate=call(IMAGE+'/gpu-switch/gate')
    try:
        m=call(LLM+'/v1/models')['data'][0]
    except urllib.error.URLError as exc:
        # An absent process is not a sleeping server. Never start it on GET.
        if not isinstance(exc.reason,ConnectionRefusedError) or not stopped(): raise
        return dict(mode='image' if gate['open'] else 'safe/transition',llm_loaded=False,
                    llm_asleep=True,llm_stopped=True,image=gate,gpu=gpu(),ram=ram())
    asleep=m.get('asleep') is True; loaded=m['status']['value']=='loaded'
    mode='image' if asleep and gate['open'] else 'llm' if loaded and not asleep and not gate['open'] else 'safe/transition'
    return dict(mode=mode,llm_loaded=loaded,llm_asleep=asleep,image=gate,gpu=gpu(),ram=ram())


def wait_for(predicate, seconds, message):
    end=time.monotonic()+seconds
    while time.monotonic()<end:
        if predicate(): return
        time.sleep(.25)
    raise RuntimeError(message)


def start_cad(s):
    call(IMAGE+'/gpu-switch/gate',{'action':'close'})
    try:
        wait_for(lambda:call(IMAGE+'/gpu-switch/gate')['idle'],300,'Image queue still busy')
        call(IMAGE+'/gpu-switch/gate',{'action':'offload'})
        IMAGE_OWNER.touch()
        if not s['llm_asleep'] and call(LLM+'/sleep',{},timeout=150).get('status')!='asleep':
            raise RuntimeError('LLM sleep refused')
        wait_for(lambda:gpu()['used_mib']<1500,90,'VRAM still in use')
        ready=base_status()
        if not ready['llm_asleep'] or ready['image']['open'] or not ready['image']['idle']:
            raise RuntimeError('Exclusive GPU ownership not confirmed')
        if ready['ram']['available_mib']<8192:
            raise RuntimeError('Insufficient memory for CAD')
        cad_control('start')
        def confirmed():
            if not cad_running():
                raise RuntimeError('CAD service stopped during startup')
            try:
                return status()['mode']=='cad'
            except (OSError,RuntimeError,KeyError,IndexError):
                return False
        wait_for(confirmed,180,'CAD startup timed out')
    except Exception:
        if cad_running():
            cad_control('stop')
        if base_status()['llm_asleep']:
            if gpu()['used_mib']<1500 or s['image']['open']:
                call(IMAGE+'/gpu-switch/gate',{'action':'open'})
        else:
            IMAGE_OWNER.unlink(missing_ok=True)
        raise


def switch(target):
    if target not in ('llm','image','cad'): raise ValueError('unknown GPU owner')
    if not LOCK.acquire(blocking=False): raise RuntimeError('another transition is in progress')
    start=time.monotonic()
    try:
        s=status()
        if s['mode']==target:
            if target in ('image','cad'): IMAGE_OWNER.touch()
            else: IMAGE_OWNER.unlink(missing_ok=True)
            return dict(s,seconds=0,changed=False)
        if cad_running():
            cad_control('stop')
            wait_for(lambda:not cad_running() and gpu()['used_mib']<1500,45,'CAD did not release GPU')
            s=base_status()
        if target=='cad':
            start_cad(s)
        elif target=='image':
            # The warm image cache already occupies RAM on subsequent switches.
            if s['ram']['total_mib']<90000 or s['ram']['available_mib']<16000:
                raise RuntimeError('Insufficient RAM headroom for safe dual-model residency')
            call(IMAGE+'/gpu-switch/gate',{'action':'close'})
            IMAGE_OWNER.touch()
            if not s['llm_asleep']:
                r=call(LLM+'/sleep',{},timeout=150)
                if r.get('status')!='asleep': raise RuntimeError(f'LLM sleep refused: {r}')
            wait_for(lambda:status()['llm_asleep'] and gpu()['used_mib']<1500,30,'LLM VRAM not released')
            call(IMAGE+'/gpu-switch/gate',{'action':'open'})
        else:
            call(IMAGE+'/gpu-switch/gate',{'action':'close'})
            # No new prompts admitted; let existing work finish.
            wait_for(lambda:call(IMAGE+'/gpu-switch/gate')['idle'],300,'Image queue still busy; gate closed; retry later')
            call(IMAGE+'/gpu-switch/gate',{'action':'offload'})
            wait_for(lambda:gpu()['used_mib']<1500 or not status()['llm_asleep'],120,'Image VRAM not released; LLM remains asleep')
            ready=status()
            if ready.get('llm_stopped'):
                try:
                    if ready['image']['open'] or not ready['image']['idle'] or ready['gpu']['used_mib']>=1500:
                        raise RuntimeError('Image service did not release the GPU')
                    if ready['ram']['available_mib']<52000:
                        raise RuntimeError('Insufficient RAM for a cold model start')
                    IMAGE_OWNER.unlink(missing_ok=True)
                    subprocess.run(['sudo','-n','/usr/bin/systemctl','start','lapilli.service'],check=True,timeout=100)
                    def confirmed():
                        try: return status()['mode']=='llm'
                        except (urllib.error.URLError,RuntimeError): return False
                    wait_for(confirmed,180,'Cold start not confirmed')
                except Exception:
                    if stopped():
                        IMAGE_OWNER.touch()
                        if gpu()['used_mib']<1500: call(IMAGE+'/gpu-switch/gate',{'action':'open'})
                    raise
            else:
                IMAGE_OWNER.unlink(missing_ok=True)
            if not ready.get('llm_stopped') and ready['llm_asleep']:
                r=call(LLM+'/wake',{},timeout=150)
                if r.get('status')!='awake': raise RuntimeError(f'LLM wake refused: {r}')
        s=status()
        if s['mode']!=target: raise RuntimeError(f'ownership not confirmed: {s}')
        return dict(s,seconds=round(time.monotonic()-start,3),changed=True)
    finally: LOCK.release()


class Handler(BaseHTTPRequestHandler):
    def send(self,code,body):
        raw=json.dumps(body).encode();self.send_response(code);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(raw)));self.end_headers();self.wfile.write(raw)
    def do_GET(self):
        if self.path!='/status': self.send(404,{'error':'unknown endpoint'});return
        try:self.send(200,status())
        except Exception as e:self.send(503,{'error':str(e)})
    def do_POST(self):
        if self.path!='/switch': self.send(404,{'error':'unknown endpoint'});return
        try:
            n=int(self.headers.get('Content-Length','0'))
            if not 0<n<=1024:raise ValueError('invalid body size')
            self.send(200,switch(json.loads(self.rfile.read(n))['mode']))
        except (ValueError,KeyError) as e:self.send(400,{'error':str(e)})
        except Exception as e:self.send(409,{'error':str(e)})


if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('action',choices=['serve','status','llm','image']);a=p.parse_args()
    if a.action=='serve':ThreadingHTTPServer(('127.0.0.1',8090),Handler).serve_forever()
    else: print(json.dumps(call(API+('/status' if a.action=='status' else '/switch'),None if a.action=='status' else {'mode':a.action},timeout=650),indent=2))
