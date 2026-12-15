const sources=new Set<string>();
export const setUnsavedSource=(key:string,value:boolean)=>{if(value)sources.add(key);else sources.delete(key)};
export const setEditorUnsaved=(value:boolean)=>{setUnsavedSource('editor',value)};
export const confirmLeavingEditor=()=>!sources.size||window.confirm('Есть изменения без подтверждения сервера. Если уйти, они могут потеряться. Продолжить?');
export const guardEditorUnload=(event:BeforeUnloadEvent)=>{if(sources.size){event.preventDefault();event.returnValue=''}};
