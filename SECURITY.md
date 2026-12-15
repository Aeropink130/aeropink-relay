# Seguridad

Aeropink Relay niega el acceso por defecto. Solo el usuario de Telegram vinculado, en un chat privado cuyo identificador coincide con el del usuario, puede consultar o enviar instrucciones.

## Telegram

La Bot API no ofrece cifrado de extremo a extremo. El texto de una instrucción viaja por los servidores de Telegram. No envíes secretos, tokens ni el contenido de un transcript.

Relay no reenvía el razonamiento interno ni el transcript completo. El resultado visible es el texto plegado de la respuesta. Las respuestas completas de herramientas no se almacenan: solo título, clase, estado y ruta cuando existen.

## Credenciales

El token del bot se pide en la terminal sin eco y no se acepta como argumento. Se guarda cifrado con DPAPI del usuario actual (`CryptProtectData`, ámbito de usuario, sin interfaz). No se copia al entorno de Grok ni al coordinador hijo.

DPAPI impide que otro usuario de Windows, o una copia del archivo en otra máquina, lea el token. No protege contra un proceso del mismo usuario mientras la sesión está abierta.

La base de datos, el secreto IPC y el directorio de datos se restringen con `icacls` al SID actual. El secreto IPC autentica el named pipe. Un mensaje sin ese secreto se cierra.

## Instrucciones

- No hay un comando para ejecutar PowerShell, CMD ni otro shell.
- La longitud máxima es 4000 caracteres.
- Se rechazan caracteres de control y secuencias ANSI.
- Hace falta una sesión válida, estado `IDLE`, canal disponible y el candado libre.
- Una sesión que no es compartida ni ACP remota rechaza el texto de Telegram.
- Un segundo escritor de la misma sesión recibe el rechazo de estado o de candado. Dos proyectos no comparten ese candado.
- `/pause` se persiste antes de responder y bloquea instrucciones nuevas de Telegram. No concede permisos ni reanuda una entrega dudosa.
- `/resume` solo retira la pausa.
- Una entrega no confirmada no se repite.
- Después de reiniciar el coordinador, las instrucciones pendientes, en envío o inciertas no se ejecutan.
- Recuperar una sesión terminal tampoco las reenvía. Hace falta un registro explícito; un heartbeat no saca la sesión de un estado terminal.
- Los registros de recuperación y de cierre no guardan prompts, respuestas, razonamiento, tokens ni el secreto IPC. Un cierre pedido y una desconexión inesperada quedan distinguidos.
- La consola local no hereda la sesión seleccionada en Telegram.
- Una respuesta visible se conserva hasta 1 MiB UTF-8. El archivo que Telegram recibe por encima de 24 KiB contiene solo ese resultado redactado, no archivos del proyecto. Los registros no incluyen la respuesta completa.
- Al arrancar, los updates acumulados no se ejecutan. Un `/pause` de ese backlog deja el control en pausa. Un `/resume` antiguo no lo reactiva. Las instrucciones antiguas hay que enviarlas de nuevo.

## Permisos de Grok

`REMOTE_APPROVAL_ENABLED` es `false`. Relay no activa `always-approve` ni `bypassPermissions`. La terminal interactiva usa `--permission-mode default`. El modo ACP arranca con `grok.exe agent stdio` y no recibe `--permission-mode`.

Hallazgos de la auditoría de esta versión:

- Desactivar `fs` y `terminal` en `clientCapabilities` impide que Relay ejecute esas operaciones en nombre del agente. Grok conserva herramientas internas en su propio proceso.
- En una prueba real de 0.1.1, Grok creó un archivo sin emitir `session/request_permission`. Esa escritura no pasó por el cliente ACP ni por una aprobación de Relay.
- No hay una política ACP verificable que cubra esas herramientas. La aprobación remota permanece bloqueada. Toda solicitud de producción se responde con `outcome: cancelled`.
- La consola y Telegram muestran proyecto, sesión, herramienta, operación, destino y las opciones reales del protocolo. Los botones no se publican mientras la aprobación remota esté bloqueada.
- `allow_always` y `reject_always` se rechazan aunque la aprobación remota se activara en una prueba. No hay autorización global desde Telegram.
- Cada solicitud tiene identificador de un solo uso, caduca a los 120 segundos, se resuelve una vez y no acepta una decisión de otra sesión ni de un usuario no vinculado.

El código que elige `allow_once` existe para cuando exista una política verificable. No está activo en esta versión.

## Aislamiento de la instancia 0.1.1

El pipe de 0.2.0 incluye el usuario y el directorio de datos. El pipe de 0.1.1 incluye solo el usuario. Si ese pipe antiguo está abierto y `AEROPINK_RELAY_HOME` no está definido, el modo compartido y `relay attach` se niegan. No uses la variable de entorno para conectar v0.2.0 al directorio de la instancia que sigue en marcha, y no arranques otro `getUpdates` del mismo bot.

## Hooks y registros

El receptor valida el tamaño y el esquema, escribe en una bandeja local y termina. No llama a Telegram. Los registros y los cuerpos de eventos pasan por un redactor de tokens, claves `sk-` y cabeceras `Bearer`.

## Superficie que queda en el usuario

Quien controle la cuenta de Telegram vinculada puede enviar instrucciones a una sesión ACP remota o compartida. Quien controle la sesión de Windows puede leer los datos locales y escribir en la consola adjunta. Relay no convierte esas dos condiciones en una aprobación automática de herramientas.
