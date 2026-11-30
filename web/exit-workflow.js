/** An explicit Leave is the only action here that may save a document. */
export function createExitWorkflow({getSessions, isDirty, confirm, prepare, save, flush, reconcileConflict=()=>false, beforeClose=()=>{}, onPhase=()=>{}, onError=()=>{}}) {
  let operation=null, phase='idle';
  const setPhase=value=>{phase=value;onPhase(value);};
  const unsettled=s=>isDirty(s)||s.saving||s.saveUncertain||s.conflict||s.pendingUploads.size;
  async function run() {
    try {
      setPhase('confirm');
      if(await confirm()!=='leave')return false;
      setPhase('saving');
      await prepare();
      const sessions=[...getSessions()];
      // An already submitted save keeps its own snapshot. Wait for it before
      // taking the exit snapshot, which also includes pending image uploads.
      for(const session of sessions){
        await Promise.all([...session.pendingUploads]);
        if(session.saving)await session.saving.catch(()=>{});
      }
      for(const session of sessions){
        if((session.saveUncertain||session.conflict)&&!await reconcileConflict(session))
          throw new Error(`${session.doc.name} 的保存存在冲突或结果尚待核对。窗口已保留，请核对后再退出。`);
        if(isDirty(session))await save(session);
      }
      for(const session of sessions)await flush(session);
      const current=[...getSessions()];
      if(current.length!==sessions.length||current.some((s,i)=>s!==sessions[i]||unsettled(s)))throw new Error('保存期间文档又有变化，窗口已保留，请检查后再退出。');
      await beforeClose(sessions);
      setPhase('approved');
      return true;
    } catch(error) {
      setPhase('error');
      await onError(error);
      return false;
    } finally {
      if(phase!=='approved')setPhase('idle');
    }
  }
  return {
    request(){
      if(phase==='approved')return Promise.resolve(true);
      if(!operation)operation=run().finally(()=>{operation=null;});
      return operation;
    },
    revoke(){if(!operation)setPhase('idle');},
    get busy(){return phase!=='idle';},
    get approved(){return phase==='approved';}
  };
}
