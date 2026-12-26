import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {ListToolsRequestSchema,CallToolRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {createSearch} from './web-search-core.mjs';
const search=createSearch();
const server=new Server({name:'enki-web-search',version:'1.0.0'},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:[
 {name:'search',description:'Free Enki web search: LAN SearXNG first, then isolated installed Chromium search; GitHub repository discovery when requested. No paid API or keys. Returns source links or explicit failure with cooldown; never bypass CAPTCHA or access restrictions.',inputSchema:{type:'object',properties:{query:{type:'string',maxLength:2000},scope:{type:'string',enum:['auto','web','github'],description:'auto uses GitHub repository fallback only for queries explicitly mentioning GitHub; github searches repositories directly'},numResults:{type:'integer',minimum:1,maximum:10}},required:['query'],additionalProperties:false}},
 {name:'status',description:'Read search provider availability and retry timestamps without making network requests.',inputSchema:{type:'object',properties:{},additionalProperties:false}}
]}));
server.setRequestHandler(CallToolRequestSchema,async(request,extra)=>{try{
 const result=request.params.name==='status'?{providers:search.status()}:request.params.name==='search'?await search.search(request.params.arguments,extra.signal):(()=>{throw Error('Unknown tool');})();
 return {isError:!!result.isError,content:[{type:'text',text:JSON.stringify(result)}]};
}catch{return{isError:true,content:[{type:'text',text:'Search cancelled or invalid arguments. No automatic retry.'}]};}});
process.stdin.on('end',()=>void server.close());
await server.connect(new StdioServerTransport());
