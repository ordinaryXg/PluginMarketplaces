const {spawnSync,spawn}=require("node:child_process");
const path=require("node:path");
const fs=require("node:fs");
const readline=require("node:readline");
function connect({binary,home}) {
  const root=path.join(home,"data","main-agent-feishu");
  fs.mkdirSync(root,{recursive:true});
  const options={windowsHide:true,encoding:"utf8",env:{...process.env,LARKSUITE_CLI_CONFIG_DIR:path.join(root,"config"),LARKSUITE_CLI_NO_UPDATE_NOTIFIER:"1"}};
  const cli=binary;
  function imageMessage(message) {
  const id = message.message_id;
  // The event consumer renders rich text for display. Read the original nodes
  // so user-written Markdown cannot be mistaken for an attachment.
  const fetched = spawnSync(cli, ["api", "GET", "/open-apis/im/v1/messages/" + id, "--as", "bot"],
    { ...options, encoding: "utf8", timeout: 15000 });
  if (fetched.status !== 0) throw new Error("message lookup failed");
  const item = JSON.parse(fetched.stdout).data?.items?.find(item => item.message_id === id);
  if (!item || item.msg_type !== message.message_type || item.sender?.id !== message.sender_id)
    throw new Error("message mismatch");
  const body = JSON.parse(item.body.content);
  const rows = item.msg_type === "image" ? [[{ tag: "img", image_key: body.image_key }]] : body.content;
  if (!Array.isArray(rows)) throw new Error("invalid body");
  const parts = [body.title || ""];
  for (const row of rows) {
    let line = "";
    for (const node of row) {
      if (node.tag !== "img") { line += node.text || node.user_name || ""; continue; }
      const key = node.image_key;
      if (typeof key !== "string" || !/^img_[a-z0-9_-]{1,150}$/i.test(key)) throw new Error("invalid image key");
      const dir = path.join(root, "images", id);
      fs.mkdirSync(dir, { recursive: true });
      const download = spawnSync(cli, ["im", "+messages-resources-download", "--as", "bot",
        "--message-id", id, "--file-key", key, "--type", "image", "--output", key, "--json"],
        { ...options, cwd: dir, encoding: "utf8", timeout: 30000 });
      if (download.status !== 0) throw new Error("image download failed");
      const saved = JSON.parse(download.stdout).data?.saved_path;
      if (!saved || path.dirname(path.resolve(dir, saved)) !== dir || !fs.statSync(path.resolve(dir, saved)).size)
        throw new Error("missing image");
      line += "\n[飞书图片，请用 view_image 查看原图] " + path.resolve(dir, saved) + "\n";
    }
    parts.push(line);
  }
  return parts.join("\n").trim();
}
  function read(args) {
    const result=spawnSync(binary,args,{...options,timeout:30000});
    if(result.status!==0)throw Error("飞书请求未完成，请检查应用权限或在插件设置重新授权。");
    const body=JSON.parse(result.stdout);
    if(body.ok===false||body.code)throw Error("飞书拒绝了操作。");
    return body.data||body;
  }
  const ownerFile=path.join(root,"plugin-owner.json");
  function identity(){
    const state=read(["auth","status","--json"]);
    if(fs.existsSync(ownerFile)){
      const owner=JSON.parse(fs.readFileSync(ownerFile,"utf8"));
      if(owner.app===state.appId&&/^ou_[a-z0-9_-]+$/i.test(owner.id))
        return {profile:state.appId+":"+owner.id,org:state.appId,name:owner.id};
    }
    const user=read(["api","GET","/open-apis/authen/v1/user_info","--as","user"]);
    const id=user.open_id||user.data?.open_id;
    if(!state.appId||!/^ou_[a-z0-9_-]+$/i.test(id))throw Error("请先完成应用配置和本人身份验证。");
    return {profile:state.appId+":"+id,org:state.appId,name:user.name||id};
  }
  function run(args){
    const result=spawnSync(binary,args,{...options,stdio:"inherit"});
    if(result.status!==0)throw Error("飞书授权未完成");
  }
  return {
    async setup(){
      let state;try{state=read(["auth","status","--json"])}catch{}
      if(!state?.appId){run(["config","init","--new","--force-init"]);state=read(["auth","status","--json"])}
      if(!state.appId)throw Error("飞书应用尚未配置");
      const prompt=require("node:readline/promises").createInterface({input:process.stdin,output:process.stdout});
      try{
        const mode=(await prompt.question("选择身份：1 仅机器人，2 机器人和用户（文档只读） » ")).trim();
        if(mode==="1"){
          const id=(await prompt.question("允许操作此工作区的本人飞书 Open ID（ou_ 开头） » ")).trim();
          if(!/^ou_[a-z0-9_-]+$/i.test(id))throw Error("无效的 Open ID");
          const tmp=ownerFile+"."+process.pid+".tmp";
          fs.writeFileSync(tmp,JSON.stringify({app:state.appId,id}),{flag:"wx",mode:0o600});fs.renameSync(tmp,ownerFile);
        }else if(mode==="2"){
          run(["auth","login","--scope","contact:user.base:readonly docx:document:readonly"]);
          if(fs.existsSync(ownerFile))fs.unlinkSync(ownerFile);
        }else throw Error("已取消授权");
      }finally{prompt.close()}
    },
    cli(args){run(args)},
    request(action,input){
      const account=identity();
      if(action==="authorize"||action==="identity")return account;
      if(input.profile!==account.profile)throw Error("账号已变化，请重新授权。");
      if(action==="groups"){
        const data=read(["im","+chat-search","--as","bot","--query",input.query,"--json"]);
        return (data.chats||data.items||[]).map(g=>({id:g.chat_id,name:g.name})).filter(g=>/^oc_[\w-]+$/.test(g.id)&&g.name);
      }
      if(action!=="initialize")throw Error("未知插件操作");
      if(input.group){
        if(!/^oc_[\w-]+$/.test(input.group.id))throw Error("无效群 ID");
        read(["api","GET","/open-apis/im/v1/chats/"+input.group.id,"--as","bot"]);
      }
      return {...account,group:input.group||null};
    },
    listen(receive,closed){
      const account=identity();
      const child=spawn(binary,["event","consume","im.message.receive_v1","--as","bot"],{...options,stdio:["pipe","pipe","ignore"]});
      child.on("error",closed);child.on("close",closed);child.stdin.on("error",()=>{});
      readline.createInterface({input:child.stdout}).on("line",line=>{
        try{
          const m=JSON.parse(line);
          if(m.type!=="im.message.receive_v1"||m.sender_type!=="user"||m.sender_id!==account.profile.split(":")[1]||
             !/^om_[\w-]+$/.test(m.message_id)||!["p2p","group"].includes(m.chat_type)||!["text","image","post"].includes(m.message_type))return;
          const group=m.chat_type==="group"?m.chat_id:null;
          if(m.chat_type==="group"&&!/^oc_[\w-]+$/.test(group))return;
          let detail=m;
          if(group&&!m.thread_id&&!m.root_id&&!m.parent_id){
            const original=read(["api","GET","/open-apis/im/v1/messages/"+m.message_id,"--as","bot"]);
            detail=original.items?.find(item=>item.message_id===m.message_id&&item.chat_id===group)||m;
          }
          const references=[detail.root_id,detail.thread_id,detail.parent_id].filter(Boolean);
          receive({profile:account.profile,group,event:m.message_id,references,topic:references[0]||(group?m.message_id:m.chat_id)||m.sender_id,text:m.message_type==="text"?m.content:imageMessage(m)});
        }catch(err){console.error("飞书消息读取失败",err.message)}
      });
      return ()=>child.kill();
    },
    reply(job,answer){
      if(identity().profile!==job.profile)throw Error("账号已切换");
      let last;
      const chars=Array.from(answer);
      for(let offset=0;offset<chars.length;offset+=3000){
        const key=require("node:crypto").createHash("sha256").update(job.token+":"+offset).digest("hex").slice(0,32);
        const result=read(["im","+messages-reply","--as","bot","--message-id",job.event,"--text",chars.slice(offset,offset+3000).join(""),"--idempotency-key",key,"--json"]);
      const id=result.message_id||result.data?.message_id;
      if(!/^om_[\w-]+$/.test(id))throw Error("未取得飞书回执");last=id;
      }
      if(!last)throw Error("没有可回复的正文");return last;
    }
  };
}
module.exports={connect};
