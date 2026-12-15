/** Accounting mutations can succeed while closing the external video room is retried. */
export function videoCleanupWarning(result:unknown):string {
 const value=result as {videoCleanup?:{status?:string,reason?:string},videoAccess?:{status?:string,reason?:string}}|null;
 const pending=[value?.videoCleanup,value?.videoAccess].find(item=>item?.status==='pending');
 return pending?(pending.reason||'Данные сохранены, но видеокомната ещё не закрыта; сервер повторит попытку. До закрытия прежнее соединение может оставаться активным.'):'';
}
