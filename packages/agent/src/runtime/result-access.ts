/** Result capabilities are valid only under the captured local policy and
 * connection lifetime. The relay exposes client labels, not authenticated
 * per-user IDs; the opaque handle is still required. */
import {configManager} from '../core/config-manager.js';
import {getCallContext} from '../context.js';
export type ResultAccess={stamp:string;owner:string};
function owner(){
 const c=getCallContext();
 return c?.remote?'remote:'+JSON.stringify([c.resultConnection??'',c.client?.name??'',c.client?.version??'']):'local';
}
export function captureResultAccess():ResultAccess|null{
 const current=configManager.resultAccessStamp(),captured=getCallContext()?.resultAccessStamp;
 if(!current||(captured!==undefined&&captured!==current))return null;
 return {stamp:current,owner:owner()};
}
export function sameResultAccess(access:ResultAccess|undefined){
 const current=captureResultAccess();return !!access&&!!current&&access.stamp===current.stamp&&access.owner===current.owner;
}
export async function authorizeResultAccess(access:ResultAccess|undefined){
 if(!access||!sameResultAccess(access))return false;
 return await configManager.verifyResultAccessStamp(access.stamp)&&sameResultAccess(access);
}
export async function captureVerifiedResultAccess(){
 await configManager.init();
 const access=captureResultAccess();
 return access&&await authorizeResultAccess(access)?access:null;
}
