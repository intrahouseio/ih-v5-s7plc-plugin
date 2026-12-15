/**
 * s7plc index.js
 */
const util = require('util');

const client = require('./client');

let nextTimer; // таймер поллинга
let waiting;   // Флаг ожидания завершения операции (содержит ts старта операции или 0)
let toWrite = []; // Массив команд на запись
let plugin;
let chanValues = {};
let chanErrors = new Set();
let channels = {};
(async () => {


  try {
    const opt = getOptFromArgs();
    const pluginapi = opt && opt.pluginapi ? opt.pluginapi : 'ih-plugin-api';
    plugin = require(pluginapi + '/index.js')();
    plugin.log('Plugin s7plc has started.', 1);

    plugin.params.data = await plugin.params.get();
    plugin.log('Received params data:' + util.inspect(plugin.params.data), 1);

    plugin.channels.data = await plugin.channels.get();
    plugin.log('Received channels data: ' + util.inspect(plugin.channels.data), 1);

    client.init(plugin);
    channels = client.addItems(plugin.channels.data);
    await client.connect();
    plugin.log('Connected!', 1);

    sendNext();
  } catch (err) {
    let res = [];
    Object.keys(channels).forEach(key => {
      res.push({ id: key, chstatus: 1, title: channels[key] });
    });
    plugin.sendData(res);
    plugin.log("err " + util.inspect(err));
    plugin.exit(8);
  }
})();

/*  sendNext
*   Отправка на контроллер запроса на чтение или запись
* 
*    Для чтения функция запускается по таймеру nextTimer 
*    Если пришла команда на запись - таймер сбрасывается и функция вызывается напрямую
*
*    Если функция вызвана, а предыдущая операция не завершена (возможно при записи )
*     то ожидаем окончания операции (для этого взводим короткий таймер)
*/
async function sendNext() {
  nextTimer = null;

  // Уже выполняется операция — ничего не делаем
  if (waiting) return;

  // Защита от отсутствующего polldelay
  let nextDelay = Number(plugin?.params?.data?.polldelay);
  if (!nextDelay || nextDelay < 50) nextDelay = 1000;

  waiting = Date.now();
  
  try {
    if (toWrite.length) {
      await write();
      nextDelay = 100;           // после записи сразу читаем
    } else {
      
      await read();
      
    }
  } catch (err) {
    // Логируем ошибку чтения/записи, чтобы не терять её
    plugin.log('sendNext error: ' + util.inspect(err), 1);
  } finally {
    waiting = 0;

    // Если за время операции появились команды записи — выполняем сразу
    const delay = toWrite.length ? 0 : nextDelay;
    scheduleNext(delay);
  }
}

// Единственная точка взвода таймера: всегда гасит предыдущий, цепочка опроса одна
function scheduleNext(delay) {
  clearTimeout(nextTimer);
  nextTimer = setTimeout(sendNext, delay);
}

/*  read
*   Отправляет команду чтения на контроллер, ожидает результат
*   Преобразует результат и отправляет данные на сервер {id, value}
*
*   !Библиотека предоставляет только функцию readAllItems
*    "It sorts a large number of items being requested from the PLC and decides 
*     what overall data areas to request, then it groups multiple small requests 
*     together in a single packet or number of packets up to the maximum length the PLC supports, 
*     then it sends multiple packets at once, for maximum speed."
*/
async function read() {
  let res = [];
  let badArr = [];
  let value;
  
  const { badQualities, values } = await client.readAll();
  if (values) {
    Object.keys(values).forEach(key => {
      if (typeof chanValues[key] !== 'object') chanValues[key] = {}
      value = values[key];
      if (badQualities) {
        if (typeof value === 'string' && value.startsWith('BAD')) {
          if (!chanErrors.has(key)) {
            chanErrors.add(key);
            res.push({ id: key, chstatus: 1, title: channels[key] })
            badArr.push(channels[key]);
          }
          return
        } 
      }

      if (plugin.params.data.sendChanges) {
        if (chanValues[key].value != value) {
          res.push({ id: key, value: value, chstatus: 0, title: channels[key] });
          chanValues[key].value = value;
        }
      } else {
        res.push({ id: key, value: value, chstatus: 0, title: channels[key] });
      }
      if (chanErrors.has(key)) chanErrors.delete(key);
    });
     
    if (res.length > 0) plugin.sendData(res);
  }
  if (badArr.length > 0) {
    plugin.log("badQualities tags" + util.inspect(badArr), 1);
  }

}
/*  write
*   Отправляет команду записи на контроллер и ожидает завершения 
*   Данные для отправки находятся в массиве toWrite = [{id, value}]
*   (возможно накопление нескольких команд при ожидании окончания предыдущей операции)
*
*  Перед отправкой данные разделяются на массивы items = ['TEST1','TEST2'] и values = [42,1] 
*   так как функция библиотеки writeItems(items, values) принимает 2 массива:
*   "Writes items to the PLC using the corresponding values"
 
*  Массив toWrite очищается
*/
async function write() {
  try {
    const items = [];
    const values = [];
    toWrite.forEach(item => {
      items.push(item.id);
      values.push(item.value);
    });
    toWrite = [];
    if (items.length > 0 && values.length > 0) {
      await client.write(items, values);
      plugin.log('Write completed ' + items + " " + values, 1);
    }

  } catch (e) {
    plugin.log('Write ERROR: ' + util.inspect(e), 1);
  }
}

function getOptFromArgs() {
  let opt;
  try {
    opt = JSON.parse(process.argv[2]); //
  } catch (e) {
    opt = {};
  }
  return opt;
}


// Сообщения от сервера
/**  act
 * Получили от сервера команду(ы) для устройства - пытаться отправить на контроллер
 *
 * @param {Array of Objects} - message.data - массив команд
 */
plugin.onAct(message => {
  //console.log('Write recieve', message);
  plugin.log('ACT data=' + util.inspect(message.data), 1);

  if (!message.data) return;
  message.data.forEach(item => {
    toWrite.push({ id: item.id, value: item.value });
  });
  // Попытаться отправить на контроллер
  // Сбросить таймер поллинга, чтобы не случилось наложения
  // Если операция выполняется - команда уйдет сразу после её завершения (см. sendNext)
  if (waiting) return;
  // Иначе сбросить таймер поллинга и отправить на контроллер немедленно
  clearTimeout(nextTimer);
  sendNext();
});

plugin.channels.onChange(async function (data) {
  try {
    clearTimeout(nextTimer);
    client.removeItems();
    plugin.channels.data = await plugin.channels.get();
    channels = {};
    channels = client.addItems(plugin.channels.data);
    chanValues = {};
    scheduleNext(0);
  } catch (e) {
    plugin.log('ERROR onChange: ' + util.inspect(e), 1);
  }

});

// Завершение работы
function terminate() {
  client.close();
}

process.on('exit', terminate);
process.on('SIGTERM', () => {
  process.exit(0);
});
