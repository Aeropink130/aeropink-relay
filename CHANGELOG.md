# Changelog

## 0.2.2 - 2026-12-14

Integridad de las respuestas. El esquema SQLite pasa a la versión 3. No cambia la aprobación remota, la autenticación de Telegram, DPAPI, el secreto IPC ni el límite de 4000 unidades UTF-16 de una instrucción.

- Una respuesta visible admite 1 MiB UTF-8. Un evento de diagnóstico sigue en 4000 unidades UTF-16. El corte respeta pares sustitutos y, si recorta, guarda el motivo y las cantidades conservadas. Una respuesta recortada no se presenta como completa.
- El IPC parte la respuesta por sesión, turno, instrucción y secuencia. Un delta agrega, un reemplazo sustituye y un snapshot que no continúa el texto anterior también sustituye. Falta, duplicado, conflicto, turno ajeno o exceso de presupuesto dejan la transferencia incompleta. No se reenvía la instrucción para recuperarla.
- Telegram deja de cortar en silencio a 3500 caracteres. Cada mensaje cabe en 4096 unidades, con numeración, y se puede reconstruir el texto sin los encabezados. A partir de 24 KiB UTF-8 el resultado visible viaja en un archivo `.txt`. Un 429 reintenta solo el fragmento pendiente. Si la entrega falla, se informa y no se repite el contenido ya enviado.
- El Markdown ya no borra acentos graves, asteriscos ni guiones bajos. El código, las tabulaciones y la indentación se conservan. Las secuencias ANSI y OSC se retiran del texto canónico.
- La consola dinámica borra exactamente la región anterior. La salida redirigida no emite secuencias de control. En PowerShell 5.1, la codificación de esa consola se ajusta solo en la sesión con `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`.
- Una interrupción solicitada no se anuncia como cancelación confirmada. El límite del modelo y un motivo de parada no reconocido quedan distinguidos. Un resultado parcial se etiqueta.
- Al arrancar, el backlog de Telegram no ejecuta instrucciones ni comandos viejos. Un `/pause` de ese backlog deja el control en pausa. Un `/resume` viejo no lo reactiva.
- `relay history repair <id>` muestra si el último resultado puede completar un evento cortado a 4000 unidades. `--apply` escribe solo cuando ese resultado es el prefijo único del mismo turno. No se ejecuta solo.

## 0.2.1 - 2026-12-14

Corrección de la recuperación de una sesión terminal y de la consola compartida. No cambia el esquema de SQLite ni las protecciones de 0.1.1 y 0.2.0.

- Una sesión `STOPPED`, `FAILED`, `DISCONNECTED` o `COMPLETED` solo vuelve a `STARTING` con un registro explícito de recuperación. El registro valida sesión, proyecto, directorio, modo e identificador de Grok, y mantiene un propietario. Un heartbeat no reactiva un estado terminal. `isTerminal` sigue rechazando el resto de eventos.
- `IDLE` llega solo después de `session/resume` o `session/load` y de la confirmación del coordinador. Si la recuperación falla, el error se informa y no se llama a `session/new`. El identificador de Relay, el de Grok, el historial y el último resultado se conservan. Las instrucciones pendientes o inciertas no se reenvían.
- El archivo ready usa un intento único y se escribe cuando el coordinador confirma `IDLE`, o `ATTACHED` al unirse a un propietario que ya está vivo. Un archivo de otro intento no se acepta.
- La consola pinta una sola respuesta por turno. Un terminal con actualización dinámica sustituye el bloque; el modo seguro muestra el texto final una vez. El editor comparte estado, borrador, historial, cursor y tamaño. Un mensaje remoto no borra el borrador.
- El envío local solo ocurre en `IDLE`. Un rechazo deja el borrador y dice si la sesión está ocupada, detenida, desconectada, iniciando o recuperándose, o si la entrega quedó incierta.
- `/detach` cierra la consola y deja el agente. `/stop` pide cancelar el turno. `/shutdown` es una parada voluntaria y queda como `STOPPED`. Ctrl+C en la terminal original y en ACP se registra como parada pedida. Un error de arranque del proceso no se clasifica como cierre voluntario.
- Los registros de recuperación, registro, confirmación, rechazo local y cierre distinguen un cierre esperado de una desconexión inesperada. No incluyen prompts, respuestas, razonamiento, tokens ni el secreto IPC.

## 0.2.0 - 2026-12-14

Windows y Telegram comparten una sesión ACP.

- `relay grok --shared` abre una consola propia sobre un único propietario ACP. No inyecta teclas en la TUI original. Siguen disponibles `relay grok` y `relay grok --acp --remote`.
- Las instrucciones locales y remotas pasan por la misma cola: identificador, sesión, origen, recepción, entrega y ejecución. Una instrucción activa por sesión. Dos proyectos pueden avanzar a la vez. La selección de Telegram no cambia el destino local.
- `relay attach` reconecta la consola si el propietario sigue vivo y no crea otro agente. `relay history` muestra el historial visible guardado en SQLite.
- `relay grok --shared --resume` distingue runtime activo, agente terminado y coordinador reiniciado. Usa `session/resume` o, en su defecto, `session/load` solo cuando el agente lo anuncia. Si no lo anuncia, el error es explícito y no abre otra conversación. Las instrucciones pendientes o inciertas no se restauran.
- El esquema SQLite pasa a la versión 2: origen, fechas, estados de entrega y ejecución, y eventos de conversación con redacción y límite de 500 por sesión.
- Las solicitudes de permiso ACP se presentan en las dos interfaces. La aprobación remota permanece bloqueada: la respuesta de producción es `outcome: cancelled`. No hay `allow_always`, `reject_always`, `always-approve` ni `bypassPermissions`.
- Cancelar desde la consola o con `/stop` queda como solicitud hasta que el agente confirma `stopReason: cancelled` o el prompt termina. `IDLE` espera esa evidencia.
- `/model` solo muestra y, para el modelo, aplica opciones que el agente anunció. No usa `session/set_model`. El consumo facturable sigue no disponible sin cifras estructuradas.
- El pipe depende del usuario y del directorio de datos. Si 0.1.1 sigue escuchando en el directorio por defecto, el modo compartido no arranca.
- Pruebas con agente, IPC y Telegram simulados. No se añadieron llamadas reales a Grok ni mensajes reales a Telegram.

## 0.1.1 - 2026-12-13

Corrección de estabilidad del receptor IPC y de la entrega de instrucciones.

- El receptor de instrucciones ya no se detiene cuando pasa una hora, o cualquier otro plazo, sin mensajes. La espera se cancela al cerrar el canal o al detener la sesión.
- El heartbeat deja de anunciar `IDLE` si el receptor terminó, el IPC o el transporte ACP no están disponibles, la sesión está en `FAILED`, `DISCONNECTED` o `UNKNOWN`, o hay una entrega sin reconciliar.
- Un heartbeat ordinario no recupera `UNKNOWN` como `IDLE`. Hace falta evidencia del proceso, del canal, del receptor y del transporte, y que no quede una instrucción incierta. Recuperar la sesión no da por ejecutada ni por omitida esa instrucción, y no la reenvía.
- Si el transporte ACP se cierra y el proceso sigue vivo, la sesión pasa a `DISCONNECTED`. Relay no abre otra sesión para sustituirla.
- La confirmación de entrega sigue siendo de 10 segundos y no mide la duración del turno. Una escritura que puede haber sido parcial queda `uncertain`, no como rechazo definitivo. Una confirmación solo cierra la instrucción y la sesión originales.
- Los registros de arranque y parada del receptor, cierres, entregas inciertas, disponibilidad y recuperación incluyen la sesión y la instrucción cuando existen. No incluyen tokens, el secreto IPC, el texto de la instrucción ni la respuesta.

## 0.1.0 - 2026-12-11

Primera versión funcional para Windows.

- Vinculación de un único chat privado de Telegram, con el token protegido por DPAPI.
- Coordinador local único para el long polling.
- Sesiones interactivas de Grok por ConPTY, con notificaciones y sin inyección remota.
- Sesión ACP dedicada para instrucciones remotas, con estados explícitos y exclusión mutua.
- Hooks de proyecto instalables y desinstalables sin modificar hooks ajenos.
- Registro de consumo solo cuando hay cifras estructuradas, sin mezclar categorías ni presentar el costo equivalente como un cargo.
- Suite de pruebas con Telegram, ACP y agentes simulados.
