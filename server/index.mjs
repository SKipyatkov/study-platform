import { createApp } from './app.mjs';
const port=Number(process.env.PORT||3001);
const host=process.env.HOST||'127.0.0.1';
import {localPassword, passwordFile} from './demo-password.mjs';
const demo = process.env.DEMO_MODE === '1';
if (demo && (!['127.0.0.1','::1','localhost'].includes(host) || process.env.NODE_ENV === 'production')) {
  throw new Error('Демонстрация доступна только локально в режиме разработки');
}
const app=createApp({demoPassword:demo ? localPassword() : undefined});
if (demo) console.log('Пароль новых тестовых аккаунтов хранится в ' + passwordFile);
app.server.listen(port,host,()=>console.log(`Мастер кода: http://${host}:${port}${process.env.DEMO_MODE==='1'?' (демонстрационные данные)':''}`));
for(const signal of ['SIGINT','SIGTERM']) process.on(signal,()=>app.server.close(()=>{app.db.close();process.exit(0);}));
