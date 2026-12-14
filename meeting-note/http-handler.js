const errors={AUTH_REQUIRED:401,INVALID_PAYLOAD:400,IDEMPOTENCY_CONFLICT:409};
export function notesMeetingHttpHandler({receive}) {
  return async (req,res)=>{
    const reply=(status,payload)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(payload));};
    if(req.method!=='POST'||req.url!=='/mcp/create_meeting_note')return reply(404,{error:'NOT_FOUND'});
    if((req.headers['content-type']??'').split(';')[0]!=='application/json')return reply(415,{error:'JSON_REQUIRED'});
    const token=/^Bearer ([A-Za-z0-9._~-]{1,4096})$/.exec(req.headers.authorization??'')?.[1];
    if(!token)return reply(401,{error:'AUTH_REQUIRED'});
    const chunks=[];let bytes=0;
    try {
      for await(const chunk of req){bytes+=chunk.length;if(bytes>65536){reply(413,{error:'PAYLOAD_TOO_LARGE'});return;}chunks.push(chunk);}
      let payload;
      try {payload=JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {return reply(400,{error:'INVALID_PAYLOAD'});}
      const result=await receive(payload,{delegation:token,idempotencyKey:req.headers['idempotency-key']});
      return reply(200,result);
    } catch(e){const status=Object.hasOwn(errors,e.message)?errors[e.message]:500;return reply(status,{error:status===500?'INTERNAL_ERROR':e.message});}
  };
}
