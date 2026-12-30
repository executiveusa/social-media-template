import {createHash, randomUUID} from 'node:crypto';

const ALIASES={
  instagram:['instagram','instagram-standalone'],
  facebook:['facebook','facebook-page','facebook_page'],
  linkedin:['linkedin','linkedin-page','linkedin_page'],
  tiktok:['tiktok'],
  youtube:['youtube'],
  x:['x','twitter']
};

const HEX64=/^[a-f0-9]{64}$/;
const CLOUD_HOST=/(^|\.)postiz\.com$/i;

// In-process CAS reservation ledger (production injects durable atomic SQLite/DB ledger)
const defaultReservations=new Map();

function canonicalJson(value){
  if(value===null||typeof value!=='object') return JSON.stringify(value);
  if(Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys=Object.keys(value).sort();
  return `{${keys.map(k=>`${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export function computeDigest(value){
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

export function computeManifestDigest({tenant,drop,variants}){
  return computeDigest({
    tenant:String(tenant||''),
    dropId:String(drop?.id||''),
    scheduledAt:drop?.scheduledAt?new Date(drop.scheduledAt).toISOString():null,
    variants:(Array.isArray(variants)?variants:[]).map(v=>({
      platform:String(v?.platform||''),
      text:String(v?.text||''),
      media:drop?.platformMedia?.[v?.platform]??drop?.media??null,
      target:drop?.targets?.[v?.platform]?.integrationId??null
    }))
  });
}

export function resolvePrivateBaseUrl(){
  const raw=String(process.env.POSTIZ_API_URL||'').trim();
  if(!raw) return {ok:false,status:503,error:'postiz_private_url_required'};
  let parsed;
  try{parsed=new URL(raw);}catch{return {ok:false,status:400,error:'invalid_postiz_url'};}
  if(parsed.protocol!=='http:'&&parsed.protocol!=='https:') return {ok:false,status:400,error:'invalid_postiz_protocol'};
  if(CLOUD_HOST.test(parsed.hostname)&&process.env.POSTIZ_ALLOW_CLOUD!=='1'){
    return {ok:false,status:403,error:'postiz_cloud_fallback_blocked'};
  }
  return {ok:true,url:`${raw.replace(/\/$/,'')}/public/v1`};
}

const token=()=>process.env.POSTIZ_API_KEY||'';

async function request(path,{method='GET',body}={}){
  if(!token()) return {ok:false,status:503,data:{error:'postiz_not_configured'}};
  const base=resolvePrivateBaseUrl();
  if(!base.ok) return {ok:false,status:base.status,data:{error:base.error}};
  try{
    const response=await fetch(`${base.url}${path}`,{
      method,
      redirect:'manual',
      headers:{Authorization:token(),...(body?{'Content-Type':'application/json'}:{})},
      ...(body?{body:JSON.stringify(body)}:{})
    });
    if(response.status>=300&&response.status<400){
      return {ok:false,status:502,data:{error:'postiz_redirect_blocked',upstreamStatus:response.status}};
    }
    const text=await response.text();
    let data; try{data=text?JSON.parse(text):null;}catch{data={raw:text};}
    return {ok:response.ok,status:response.status,data};
  }catch(error){
    return {ok:false,status:502,data:{error:'postiz_request_failed',message:error.message}};
  }
}

export async function listPostizIntegrations(){
  return request('/integrations');
}

export async function uploadPostizFromUrl(url){
  if(!/^https:\/\//i.test(String(url||''))) return {ok:false,status:400,data:{error:'https_url_required'}};
  return request('/upload-from-url',{method:'POST',body:{url}});
}

const identity=integration=>String(integration?.identifier||integration?.type||integration?.provider||integration?.service||'').toLowerCase();
const matchesPlatform=(integration,platform)=>ALIASES[platform]?.includes(identity(integration))||false;

export function resolveIntegration(integrations,platform,target={}){
  const list=Array.isArray(integrations)?integrations:[];
  if(target?.integrationId){
    const exact=list.find(item=>String(item?.id)===String(target.integrationId));
    if(!exact) return {ok:false,error:'integration_not_found',platform,integrationId:target.integrationId};
    if(!matchesPlatform(exact,platform)) return {ok:false,error:'integration_platform_mismatch',platform,integrationId:target.integrationId};
    return {ok:true,integration:exact};
  }
  const matches=list.filter(item=>matchesPlatform(item,platform));
  if(matches.length===0) return {ok:false,error:'no_connected_integration',platform};
  if(matches.length>1) return {ok:false,error:'multiple_integrations_require_target',platform,candidates:matches.map(item=>({id:item.id,name:item.name||item.displayName||null,identifier:identity(item)}))};
  return {ok:true,integration:matches[0]};
}

function mediaFor(drop,platform){
  const source=drop?.platformMedia?.[platform]??drop?.media;
  if(!source) return {ok:true,image:[]};
  const list=Array.isArray(source)?source:[source];
  const image=[];
  for(const item of list){
    if(typeof item==='string'){
      if(!/^https:\/\//i.test(item)) return {ok:false,error:'media_must_be_https_or_postiz_asset',platform,value:item};
      image.push({path:item});
    }else if(item&&typeof item==='object'&&item.path){
      image.push({...(item.id?{id:item.id}:{}),path:item.path});
    }else return {ok:false,error:'invalid_media',platform};
  }
  return {ok:true,image};
}

export function buildPostizPosts({drop,variants,integrations,tenantBinding}){
  const posts=[]; const errors=[];
  for(const variant of variants){
    const resolved=resolveIntegration(integrations,variant.platform,drop?.targets?.[variant.platform]);
    if(!resolved.ok){errors.push(resolved);continue;}
    if(tenantBinding?.channels){
      const allowedPlatform=tenantBinding.channels[String(resolved.integration.id)];
      if(allowedPlatform!==variant.platform){
        errors.push({ok:false,error:'tenant_channel_not_allowed',platform:variant.platform,integrationId:resolved.integration.id});
        continue;
      }
    }
    const media=mediaFor(drop,variant.platform);
    if(!media.ok){errors.push(media);continue;}
    const providerType=identity(resolved.integration)||variant.platform;
    posts.push({
      integration:{id:resolved.integration.id},
      value:[{content:variant.text,image:media.image}],
      settings:{__type:providerType,...(drop?.platformSettings?.[variant.platform]||{})}
    });
  }
  return {ok:errors.length===0,posts,errors};
}

export function validateApproval(approval,context={}){
  if(approval?.approved!==true) return {ok:false,error:'human_approval_required'};
  const approver=String(approval?.approvedBy||'').trim();
  if(!approver) return {ok:false,error:'approvedBy_required'};
  const approvedMs=Date.parse(approval?.approvedAt||'');
  if(!approval?.approvedAt||Number.isNaN(approvedMs)) return {ok:false,error:'approvedAt_required'};

  // Hardened checks when strict/trusted context is supplied (or always enforced on scheduleWithPostiz)
  if(context?.strict){
    if(approval.authenticated!==true) return {ok:false,error:'trusted_authority_required'};
    if(approval.revoked===true) return {ok:false,error:'approval_revoked'};
    if(approval.approvalScope!=='schedule_exact_batch') return {ok:false,error:'invalid_approval_scope'};
    const nowMs=context.now?Date.parse(context.now):Date.now();
    const expiresMs=Date.parse(approval.expiresAt||'');
    if(!approval.expiresAt||Number.isNaN(expiresMs)||nowMs>=expiresMs||nowMs<approvedMs){
      return {ok:false,error:'approval_expired_or_not_yet_valid'};
    }
    const tb=context.tenantBinding;
    if(!tb||!tb.active||tb.sealed===true) return {ok:false,error:'tenant_inactive_or_sealed'};
    if(String(approval.tenant||'')!==String(tb.tenant||'')) return {ok:false,error:'tenant_mismatch'};
    if(!Array.isArray(tb.allowedApprovers)||!tb.allowedApprovers.includes(approver)){
      return {ok:false,error:'approver_not_authorized_for_tenant'};
    }
    if(!HEX64.test(String(approval.manifestSha256||''))||approval.manifestSha256!==context.manifestDigest){
      return {ok:false,error:'manifest_digest_mismatch'};
    }
  }
  return {ok:true};
}

export function reserveIdempotencyKey(key,record,ledger=defaultReservations){
  if(ledger.has(key)) return {ok:false,error:'reconcile_existing_receipt',existing:ledger.get(key)};
  ledger.set(key,record);
  return {ok:true};
}

export async function createPrivateDraftWithPostiz({drop,variants,tenantBinding}){
  if(!tenantBinding||!tenantBinding.active||tenantBinding.sealed===true){
    return {status:403,body:{error:'tenant_inactive_or_sealed'}};
  }
  if(!token()) return {status:503,body:{error:'postiz_not_configured',dryRun:true,mode:'draft',drop,variants}};
  const base=resolvePrivateBaseUrl();
  if(!base.ok) return {status:base.status,body:{error:base.error}};
  const integrationsResult=await listPostizIntegrations();
  if(!integrationsResult.ok) return {status:502,body:{error:'integration_discovery_failed',provider:'postiz',upstreamStatus:integrationsResult.status}};
  const built=buildPostizPosts({drop,variants,integrations:integrationsResult.data,tenantBinding});
  if(!built.ok) return {status:409,body:{error:'provider_target_resolution_failed',details:built.errors}};
  const payload={type:'draft',shortLink:false,tags:[],posts:built.posts};
  const result=await request('/posts',{method:'POST',body:payload});
  return {status:result.ok?200:502,body:{receiptId:randomUUID(),action:'draft',provider:'postiz',dropId:drop.id,ok:result.ok,providerStatus:result.status,data:result.data}};
}

export async function scheduleWithPostiz({drop,variants,approval,tenantBinding,ledger=defaultReservations,now}){
  const manifestDigest=computeManifestDigest({tenant:tenantBinding?.tenant,drop,variants});
  const approvalCheck=validateApproval(approval,{strict:Boolean(tenantBinding),tenantBinding,manifestDigest,now});
  if(!approvalCheck.ok) return {status:409,body:approvalCheck};
  if(!drop?.scheduledAt||Number.isNaN(Date.parse(drop.scheduledAt))) return {status:400,body:{error:'valid_scheduledAt_required'}};

  // Atomic idempotency / replay protection BEFORE any outbound POST
  const idempotencyKey=computeDigest({tenant:tenantBinding?.tenant||'default',dropId:drop.id,scheduledAt:new Date(drop.scheduledAt).toISOString()});
  const reservation=reserveIdempotencyKey(idempotencyKey,{dropId:drop.id,manifestDigest,reservedAt:new Date().toISOString()},ledger);
  if(!reservation.ok) return {status:409,body:reservation};

  if(!token()) return {status:503,body:{error:'postiz_not_configured',dryRun:true,idempotencyKey,manifestDigest,drop,variants}};
  const base=resolvePrivateBaseUrl();
  if(!base.ok) return {status:base.status,body:{error:base.error}};
  const integrationsResult=await listPostizIntegrations();
  if(!integrationsResult.ok) return {status:502,body:{error:'integration_discovery_failed',provider:'postiz',upstreamStatus:integrationsResult.status,details:integrationsResult.data}};
  const built=buildPostizPosts({drop,variants,integrations:integrationsResult.data,tenantBinding});
  if(!built.ok) return {status:409,body:{error:'provider_target_resolution_failed',details:built.errors}};
  const payload={type:'schedule',date:new Date(drop.scheduledAt).toISOString(),shortLink:false,tags:[],posts:built.posts};
  const result=await request('/posts',{method:'POST',body:payload});
  const receipt={
    receiptId:randomUUID(),
    idempotencyKey,
    manifestDigest,
    createdAt:new Date().toISOString(),
    action:'schedule',
    provider:'postiz',
    dropId:drop.id,
    scheduledAt:payload.date,
    integrations:built.posts.map(post=>post.integration.id),
    providerStatus:result.status,
    ok:result.ok,
    data:result.data
  };
  ledger.set(idempotencyKey,receipt);
  return {status:result.ok?200:502,body:receipt};
}

export async function getPostAnalytics(postId,days=7){
  return request(`/analytics/post/${encodeURIComponent(postId)}?date=${encodeURIComponent(days)}`);
}

export async function getIntegrationAnalytics(integrationId,days=7){
  return request(`/analytics/${encodeURIComponent(integrationId)}?date=${encodeURIComponent(days)}`);
}
