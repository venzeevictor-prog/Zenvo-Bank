import crypto from 'node:crypto';
import { query } from '../../database/pool.js';
import { hashToken, verifySessionJwt } from '../../middleware/auth.js';

const rooms = new Map();
const clients = new Set();
const frame = (value, opcode=1) => {
  const body=Buffer.from(typeof value==='string'?value:JSON.stringify(value));
  let head;
  if(body.length<126){head=Buffer.from([0x80|opcode,body.length]);}
  else if(body.length<65536){head=Buffer.alloc(4);head[0]=0x80|opcode;head[1]=126;head.writeUInt16BE(body.length,2);}
  else{head=Buffer.alloc(10);head[0]=0x80|opcode;head[1]=127;head.writeBigUInt64BE(BigInt(body.length),2);}
  return Buffer.concat([head,body]);
};
function send(client,data){if(!client.socket.destroyed)client.socket.write(frame(data));}
function remove(client){clients.delete(client);for(const room of client.rooms){const set=rooms.get(room);set?.delete(client);if(!set?.size)rooms.delete(room);}}
function parseCookies(header=''){return Object.fromEntries(header.split(';').map(x=>{const i=x.indexOf('=');return i<0?['','']:[x.slice(0,i).trim(),decodeURIComponent(x.slice(i+1).trim())]}));}
async function authenticate(req){
 const cookies=parseCookies(req.headers.cookie), token=cookies.zb_staff_session||cookies.zb_session;
 if(!token)return null;
 let payload;try{payload=verifySessionJwt(token,cookies.zb_staff_session?'staff':'customer')}catch{return null}
 const kind=payload.kind;
 if(kind==='customer'){
  const r=await query(`SELECT s.id,u.id AS owner_id,u.status FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.kind='customer' AND s.revoked_at IS NULL AND s.expires_at>now() AND u.deleted_at IS NULL`,[hashToken(token)]);
  return r.rows[0]?{kind,userId:r.rows[0].owner_id,status:r.rows[0].status}:null;
 }
 const r=await query(`SELECT s.id,st.id AS owner_id,st.status,COALESCE(bool_or(rp.permission_code='support.respond'),false) AS can_support FROM user_sessions s JOIN staff_users st ON st.id=s.staff_id LEFT JOIN staff_role_assignments a ON a.staff_id=st.id LEFT JOIN role_permissions rp ON rp.role_id=a.role_id WHERE s.token_hash=$1 AND s.kind='staff' AND s.revoked_at IS NULL AND s.expires_at>now() GROUP BY s.id,st.id`,[hashToken(token)]);
 return r.rows[0]?.status==='active'&&r.rows[0]?.can_support?{kind,userId:r.rows[0].owner_id}:null;
}
async function subscribe(client,conversationId){
 if(typeof conversationId!=='string'||!/^[0-9a-f-]{36}$/i.test(conversationId))return;
 for(const previous of client.rooms){rooms.get(previous)?.delete(client);if(!rooms.get(previous)?.size)rooms.delete(previous);}client.rooms.clear();
 const sql=client.kind==='staff'?'SELECT id FROM support_conversations WHERE id=$1':'SELECT id FROM support_conversations WHERE id=$1 AND user_id=$2';
 const args=client.kind==='staff'?[conversationId]:[conversationId,client.userId];
 if(!(await query(sql,args)).rowCount){send(client,{type:'error',message:'Conversation unavailable'});return;}
 client.rooms.add(conversationId);if(!rooms.has(conversationId))rooms.set(conversationId,new Set());rooms.get(conversationId).add(client);
 send(client,{type:'subscribed',conversationId});
}
function consume(client,chunk){
 client.buffer=Buffer.concat([client.buffer,chunk]);
 while(client.buffer.length>=2){
  const a=client.buffer[0],b=client.buffer[1],opcode=a&15,masked=Boolean(b&128);let len=b&127,offset=2;
  if(len===126){if(client.buffer.length<4)return;len=client.buffer.readUInt16BE(2);offset=4}
  else if(len===127){if(client.buffer.length<10)return;const big=client.buffer.readBigUInt64BE(2);if(big>65536n){client.socket.destroy();return}len=Number(big);offset=10}
  if(!masked){client.socket.destroy();return}
  if(client.buffer.length<offset+4+len)return;
  const mask=client.buffer.subarray(offset,offset+4);offset+=4;
  const payload=Buffer.from(client.buffer.subarray(offset,offset+len));for(let i=0;i<payload.length;i++)payload[i]^=mask[i%4];
  client.buffer=client.buffer.subarray(offset+len);
  if(opcode===8){client.socket.end(frame('',8));return}
  if(opcode===9){client.socket.write(frame(payload,10));continue}
  if(opcode!==1)continue;
  try{const msg=JSON.parse(payload.toString());if(msg.type==='subscribe')subscribe(client,msg.conversationId).catch(()=>{});else if(msg.type==='typing'&&client.rooms.has(msg.conversationId))broadcast(msg.conversationId,{type:'typing',conversationId:msg.conversationId,senderType:client.kind==='staff'?'staff':'customer'},client);}catch{}
 }
}
export function attachSupportWebSocket(server){
 server.on('upgrade',async(req,socket)=>{
  if(req.url!=='/api/v1/support/ws'){socket.destroy();return}
  try{const origin=new URL(req.headers.origin);if(origin.host!==req.headers.host){socket.destroy();return}}catch{socket.destroy();return}
  try{
   const identity=await authenticate(req);if(!identity){socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');socket.destroy();return}
   const key=req.headers['sec-websocket-key'];if(!key||req.headers.upgrade?.toLowerCase()!=='websocket'){socket.destroy();return}
   const accept=crypto.createHash('sha1').update(key+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
   socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
   const client={socket,...identity,rooms:new Set(),buffer:Buffer.alloc(0)};clients.add(client);
   socket.on('data',data=>consume(client,data));socket.on('close',()=>remove(client));socket.on('error',()=>remove(client));
   send(client,{type:'ready'});
  }catch{socket.destroy()}
 });
}
export function broadcastSupportMessage(conversationId,message){
 broadcast(conversationId,{type:'message',conversationId,message});
}
function broadcast(conversationId,event,except=null){for(const client of rooms.get(conversationId)||[])if(client!==except)send(client,event);}
