"""Transport fixture for browser tests. Requests still cross the production adapters."""
import base64
import io
import json

import httpx
from PIL import Image

import image_backend
import image_provider


def install():
    source = io.BytesIO()
    Image.new('RGB',(128,128),'teal').save(source,format='PNG')
    png = base64.b64encode(source.getvalue()).decode()
    async def target(url):
        parsed=httpx.URL(url)
        if parsed.host!='fixture.example':
            raise ValueError('测试网关地址无效')
        return parsed,{},{}
    def answer(request):
        if (request.headers.get('x-goog-api-key')!='fixture-provider-key'
                and request.headers.get('Authorization')!='Bearer fixture-provider-key'):
            return httpx.Response(401,json={'error':'Invalid credentials'})
        if request.url.path.endswith('/models'):
            listing = [{'id':m,'name':'models/'+m,'supportedGenerationMethods':['generateContent']} for m in ('test-image','saved-model','nano-banana-2')]
            return httpx.Response(200,json={'models':listing,'data':listing})
        if request.url.path.endswith(':generateContent'):
            payload=json.loads(request.content)
            if payload['generationConfig']['responseModalities']!=['TEXT','IMAGE'] or not payload['contents'][0]['parts']:
                return httpx.Response(400)
            return httpx.Response(200,json={'candidates':[{'content':{'parts':[{'inlineData':{'mimeType':'image/png','data':png}}]}}]})
        if request.url.path.endswith('/chat/completions'):
            return httpx.Response(200,json={'id':'chatcmpl-fixture','model':'nano-banana-2','choices':[{'message':{'role':'assistant','content':f'![image](data:image/png;base64,{png})'}}]})
        if request.url.path.endswith(('/images/generations','/images/edits')):
            return httpx.Response(200,json={'data':[{'b64_json':png}]})
        return httpx.Response(404)
    original=httpx.AsyncClient
    def client(*args,**kwargs):
        kwargs.setdefault('transport',httpx.MockTransport(answer))
        return original(*args,**kwargs)
    image_backend.public_target=target
    image_provider.public_target=target
    httpx.AsyncClient=client
