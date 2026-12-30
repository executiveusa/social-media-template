import assert from 'node:assert/strict';
import {
  buildPostizPosts,
  computeManifestDigest,
  resolvePrivateBaseUrl,
  scheduleWithPostiz,
  validateApproval
} from '../lib/postiz.js';

const tenantBinding={
  tenant:'macs',
  active:true,
  sealed:false,
  allowedApprovers:['bambu@owner'],
  channels:{'int_ig_1':'instagram'}
};
const drop={
  id:'drop_20261230_01',
  scheduledAt:'2026-12-31T18:00:00Z',
  targets:{instagram:{integrationId:'int_ig_1'}},
  media:['https://cdn.example.com/reel-cover.jpg']
};
const variants=[{platform:'instagram',text:'Seattle agency 3-layer hook draft.'}];
const digest=computeManifestDigest({tenant:'macs',drop,variants});

const goodApproval={
  approved:true,
  authenticated:true,
  revoked:false,
  approvedBy:'bambu@owner',
  approvedAt:'2026-12-30T10:00:00Z',
  expiresAt:'2026-12-31T23:59:00Z',
  approvalScope:'schedule_exact_batch',
  tenant:'macs',
  manifestSha256:digest
};

// 1. Missing POSTIZ_API_URL fails closed (no cloud fallback)
delete process.env.POSTIZ_API_URL;
delete process.env.POSTIZ_ALLOW_CLOUD;
assert.equal(resolvePrivateBaseUrl().error,'postiz_private_url_required');

// 2. Cloud host api.postiz.com blocked by default
process.env.POSTIZ_API_URL='https://api.postiz.com';
assert.equal(resolvePrivateBaseUrl().error,'postiz_cloud_fallback_blocked');

// 3. Explicit private URL allowed
process.env.POSTIZ_API_URL='http://127.0.0.1:14007/api';
assert.equal(resolvePrivateBaseUrl().ok,true);

// 4. Boolean-only approval rejected under strict tenantBinding
const boolOnly=validateApproval({approved:true,approvedBy:'bambu@owner',approvedAt:'2026-12-30T10:00:00Z'},{strict:true,tenantBinding,manifestDigest:digest,now:'2026-12-30T12:00:00Z'});
assert.equal(boolOnly.ok,false);
assert.equal(boolOnly.error,'trusted_authority_required');

// 5. Tampered caption breaks manifest digest
const tamperedDigest=computeManifestDigest({tenant:'macs',drop,variants:[{platform:'instagram',text:'TAMPERED TEXT'}]});
assert.equal(validateApproval(goodApproval,{strict:true,tenantBinding,manifestDigest:tamperedDigest,now:'2026-12-30T12:00:00Z'}).error,'manifest_digest_mismatch');

// 6. Cross-tenant approval rejected
assert.equal(validateApproval({...goodApproval,tenant:'kupuri'},{strict:true,tenantBinding,manifestDigest:digest,now:'2026-12-30T12:00:00Z'}).error,'tenant_mismatch');

// 7. Sealed tenant rejected (Pi protection)
assert.equal(validateApproval(goodApproval,{strict:true,tenantBinding:{...tenantBinding,sealed:true},manifestDigest:digest,now:'2026-12-30T12:00:00Z'}).error,'tenant_inactive_or_sealed');

// 8. Expired & revoked approvals rejected
assert.equal(validateApproval(goodApproval,{strict:true,tenantBinding,manifestDigest:digest,now:'2027-01-01T00:00:00Z'}).error,'approval_expired_or_not_yet_valid');
assert.equal(validateApproval({...goodApproval,revoked:true},{strict:true,tenantBinding,manifestDigest:digest,now:'2026-12-30T12:00:00Z'}).error,'approval_revoked');

// 9. Cross-tenant channel blocked in buildPostizPosts
const crossChannel=buildPostizPosts({
  drop:{...drop,targets:{instagram:{integrationId:'int_other_tenant'}}},
  variants,
  integrations:[{id:'int_other_tenant',identifier:'instagram'}],
  tenantBinding
});
assert.equal(crossChannel.ok,false);
assert.equal(crossChannel.errors[0].error,'tenant_channel_not_allowed');

// 10. Atomic replay protection prevents duplicate schedule POST
delete process.env.POSTIZ_API_KEY;
const ledger=new Map();
const first=await scheduleWithPostiz({drop,variants,approval:goodApproval,tenantBinding,ledger,now:'2026-12-30T12:00:00Z'});
assert.equal(first.status,503); // dry-run (no key), reservation recorded
const second=await scheduleWithPostiz({drop,variants,approval:goodApproval,tenantBinding,ledger,now:'2026-12-30T12:00:00Z'});
assert.equal(second.status,409);
assert.equal(second.body.error,'reconcile_existing_receipt');

console.log('POSTIZ HARDENING TEST PASS (10/10)');
