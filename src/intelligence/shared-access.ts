import {StageError} from "../diagnostics.ts";

export function sharedAccess() {
  let writer=Promise.resolve();
  const readers=new Set<Promise<void>>();
  return function run<T>(exclusive:boolean,authorize:()=>Promise<boolean>,work:()=>Promise<T>):Promise<T> {
    const ready=exclusive?Promise.all([writer,...readers]):writer;
    const result=ready.then(async()=>{
      if(!await authorize()) throw new StageError("access","Owner expired while queued");
      return work();
    });
    const finished=result.then(()=>{},()=>{});
    if(exclusive) writer=finished;
    else {
      readers.add(finished);
      void finished.then(()=>readers.delete(finished));
    }
    return result;
  };
}
