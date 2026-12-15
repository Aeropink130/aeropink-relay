# Arquitectura

Aeropink Relay 0.2.2 mantiene un solo coordinador local para Telegram y un propietario por sesión ACP compartida. Windows y Telegram entregan instrucciones a ese propietario. No hay un agente por interfaz. SQLite, en el esquema 3, es la fuente de verdad del resultado visible.

```text
Telegram Bot API                         consola local
        |                                      |
        | HTTPS long polling                   | named pipe
        v                                      v
 coordinador  ---- SQLite (esquema 3) + DPAPI + bandeja de hooks
        |
        | un propietario por sesión
        +----------------+---------------------------+
        |                |                           |
 relay grok         relay grok --acp --remote    relay grok --shared
 PTY + TUI          proceso ACP dedicado         un proceso ACP
 notificaciones     instrucciones remotas        Windows y Telegram
```

`relay attach` abre otra consola sobre el propietario que ya existe. No llama a `session/new`. Salir de la consola deja el proceso vivo. `/shutdown` lo detiene.

## Módulos

- `core`: marca 0.2.2, identificadores y máquina de estados. Una recuperación explícita es la única entrada desde un estado terminal hacia `STARTING`.
- `agents`: contrato de adaptador. Solo Grok está implementado. El modo ACP arranca `grok.exe agent stdio`. La terminal interactiva arranca `grok.exe --permission-mode default`.
- `terminal`: política de escritura y pseudoconsola. La escritura remota a una TUI interactiva se rechaza.
- `acp`: cliente JSON-RPC por stdio. `capabilities` lee `loadSession`, `sessionCapabilities.resume`, `list` y `close`. `updates` pliega el texto visible y separa herramientas, permisos y opciones de configuración.
- `shared`: instrucciones, límites, transporte segmentado, consola, historial, recuperación, modelos y permisos. `audit` fija la aprobación remota en desactivada. Una instrucción sigue en 4000 unidades UTF-16. Un diagnóstico sigue en 4000. Una respuesta visible admite 1 MiB UTF-8 y cada cuerpo IPC admite 32 KiB UTF-8. El parser de tramas sigue descartando un buffer de más de 1 000 000 caracteres.
- `runtime/shared-session`: propietario desacoplado, consola adjunta y rechazo si el pipe de 0.1.1 sigue abierto sobre el directorio por defecto.
- `hooks`: instalación idempotente, normalización y bandeja local. El receptor no hace red.
- `telegram`: cliente HTTP, sondeo, comandos y formato. El sondeo no espera el fin del turno.
- `sessions`: enrutamiento, exclusión mutua, ciclo de vida y recuperación tras un reinicio.
- `coordinator`: lock, pipe, hub de entrega y servicio. El hub reparte eventos de la sesión a las consolas suscritas.
- `security`: DPAPI, ACL, vinculación, límites, redacción, entorno de procesos hijos y nombre del pipe.
- `storage`: SQLite con `node:sqlite`. El esquema 2 añade origen, recepción, entrega, ejecución y eventos. El esquema 3 añade si el resultado y el evento están completos y el motivo cuando no lo están. La migración es transaccional e idempotente. `relay history repair` no forma parte de esa migración.
- `usage`: lectura conservadora. La ventana de contexto no se suma como consumo facturable.
- `cli`: comandos de usuario, incluidos `attach` e `history`.

## Una sesión, un escritor

Cada instrucción guarda identificador, sesión, origen `local` o `telegram`, fecha de recepción, estado de entrega y estado de ejecución. Las dos interfaces pasan por `enqueueInstruction`: la misma validación, el mismo candado y la misma entrega.

Hay una instrucción activa por sesión. Otra interfaz recibe el rechazo de estado o de candado. Dos proyectos pueden ejecutar a la vez. La respuesta queda asociada a la sesión y a la instrucción. Una entrega `uncertain` no se reenvía. `queued` y `sending` no se ejecutan después de un reinicio.

La selección de Telegram elige el destino de las instrucciones remotas. Una instrucción local lleva su propio identificador de sesión. `/pause` bloquea Telegram y no redirige la consola.

El registro de propietario es único para el identificador de Relay y para el identificador de Grok. Un segundo propietario recibe `owner_exists`.

## Estados

`STARTING`, `IDLE`, `RUNNING`, `WAITING_PERMISSION`, `COMPLETED`, `FAILED`, `DISCONNECTED`, `STOPPED`, `UNKNOWN`.

`stop` y `turn_finished` vuelven a `IDLE`. No pasan a `COMPLETED`. `COMPLETED` solo describe una salida limpia del proceso. `objectiveCompleted` permanece en falso.

Una instrucción solo se acepta en `IDLE`, con el canal disponible y sin una entrega sin reconciliar. Pedir `session/cancel` deja la ejecución en `cancel_requested`. `IDLE` espera evidencia de fin de turno: la respuesta JSON-RPC de `session/prompt` o `stopReason: cancelled`.

## Historial

Los eventos visibles son instrucciones del usuario, texto del agente, actividad de herramienta (título, clase, estado y ruta), permisos y cambios de estado. Los eventos de diagnóstico van aparte y se recortan primero. El cuerpo visible se redacta y se corta a 4000 caracteres. Cada sesión conserva como máximo 500 eventos.

Los fragmentos de una misma instrucción actualizan una fila. Dos mensajes distintos del agente se separan con una línea en blanco. El razonamiento interno no se guarda. Una repetición de `session/load` no vuelve a persistir el historial si la sesión ya tiene eventos.

`relay history` lee SQLite y no arranca un agente. `relay attach` exige un propietario vivo. Si el coordinador no está, no lo sustituye por otro proceso de Grok.

## Recuperación

`planBeforeSpawn` distingue tres casos:

- `runtime_active`: el propietario sigue registrado. La consola se adjunta.
- `agent_exited`: el proceso terminó y queda un identificador de Grok.
- `coordinator_restarted`: el coordinador marcó la sesión para reconectar.

Después de `initialize`, `planAfterCapabilities` elige `session/resume` si está anunciado y, si no, `session/load`. Si no hay ninguno, el error es explícito y no hay `session/new`. Si `session/list` está anunciado, un identificador ausente o un fallo de la lista también rechazan la recuperación. `session/load` puede repetir historia por `session/update`; con historial previo, esa repetición no se guarda.

`STOPPED`, `FAILED`, `COMPLETED` y `DISCONNECTED` no cambian con un registro implícito ni con un heartbeat. La recuperación explícita pasa a `STARTING` antes de `session/resume` o `session/load`, y a `IDLE` solo cuando el coordinador acepta `ready`. El archivo ready lleva un intento de un solo uso y esa disponibilidad confirmada. Un evento del propietario anterior no mueve la sesión del propietario nuevo.

## Pipe y datos

El pipe de 0.1.1 depende solo del usuario. El de 0.2.0 depende del usuario y de la ruta resuelta de `AEROPINK_RELAY_HOME` o del directorio por defecto. Dos directorios de datos no comparten pipe.

Si el pipe antiguo está a la escucha y no hay `AEROPINK_RELAY_HOME`, `relay grok --shared` y `relay attach` salen con código 2. Así se evita abrir v0.2.0 encima de la instancia que sigue en marcha.

El lock del coordinador sigue en el directorio de datos. Un segundo proceso no abre otro `getUpdates`.

## Permisos

El cliente ACP anuncia `fs` y `terminal` desactivados. Eso rechaza esas RPC en el proceso de Relay. No documenta ni limita las herramientas que Grok ejecuta dentro de su proceso. El lanzamiento ACP no recibe `--permission-mode`. La auditoría está en `acpPermissionBoundary()` y la aprobación remota queda en `false`.

Una solicitud se muestra en la consola y en Telegram con proyecto, sesión, herramienta, operación, destino y las opciones que llegó el protocolo. Caduca a los 120 segundos, se resuelve una vez y el identificador no se reutiliza. `allow_always` y `reject_always` se rechazan. Con la aprobación remota bloqueada, la respuesta de producción es `outcome: cancelled` y los botones no se publican.

## Hooks y consumo

El archivo del proyecto es `.grok/hooks/aeropink-relay.json`. La instalación no modifica otros hooks. Al arrancar, el coordinador mueve a `inbox/discarded` lo que ya estaba en la bandeja. Los eventos nuevos se deduplican durante tres segundos.

Solo se guardan campos numéricos explícitos de uso. `usage_update.used` y `usage_update.size` describen la ventana de contexto. La caché y el razonamiento no se suman al total. El costo se muestra como equivalente reportado. Si no hay cifras, el consumo queda no disponible.

## Correcciones que permanecen de 0.1.1

El receptor IPC no termina por inactividad. El heartbeat no anuncia `IDLE` si falta el receptor, el canal, el transporte o queda una entrega sin reconciliar. La confirmación de entrega dura 10 segundos y no mide el turno. Una confirmación cierra la instrucción y la sesión originales. Los registros no incluyen el token, el secreto IPC, el texto de la instrucción ni la respuesta.
