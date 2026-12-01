# Plan de cierre del informe y la validación de TurbiSense

Documento de trabajo para el compañero responsable y su agente de IA.

**Fecha de referencia:** 30 de noviembre de 2026.

**Versión inspeccionada:** `8551152`, rama `master`.

**Estado inicial:** tareas de cierre propuestas; este documento no acredita su ejecución.

## 1. Objetivo y alcance

Completar los ensayos, las comprobaciones técnicas y las evidencias que faltan para cerrar el informe de la Unidad III del curso Internet de las Cosas.

TurbiSense monitorea señal óptica, voltaje y temperatura para apoyar la inspección y el mantenimiento de recipientes de almacenamiento de agua. El ensayo disponible es de laboratorio. El sistema **no determina potabilidad**, y las mediciones ADC no son turbidez calibrada en NTU.

El informe ya fue reorganizado en cinco capítulos, con índices, referencias y anexos. El cierre consiste en incorporar evidencia real adicional y actualizar sus resultados, discusión y conclusiones. No se deben inventar ensayos ni convertir ejemplos simulados en observaciones físicas.

### Exigencias documentadas del docente

- Estructura: introducción; materiales y métodos; resultados; discusión; conclusiones y recomendaciones; referencias APA 7 y anexos.
- Cuatro antecedentes internacionales, cuatro nacionales y cuatro locales.
- Matriz de operacionalización de seis columnas y al menos seis indicadores en total.
- Resultados por indicador, análisis estadístico pertinente, arquitectura/infraestructura, elemento inteligente y comparación antes/después.
- Evidencias del montaje, requerimientos, pruebas funcionales, datos e instrumentos.
- Rúbrica técnica: móvil + IA + software + hardware; arquitectura por capas; tres servidores separados para cumplimiento total del criterio de infraestructura; al menos cuatro elementos de seguridad aplicados; al menos cuatro pruebas de software.

**Las cantidades de ensayos propuestas aquí son un punto de partida para el piloto, no mínimos exigidos por el docente ni un cálculo formal de tamaño muestral.** El artículo y la preparación de la exposición quedan fuera de este encargo.

## 2. Material que debe recibir el compañero

Antes de trabajar, comprobar que dispone de:

| Material | Uso |
| --- | --- |
| `Examen_Parcial_U3 - 2026.pdf` | Estructura oficial del informe. |
| `Rúbrica_Proyecto_EXAMEN_PARCIAL_U3_2026.pdf` | Criterios de evaluación. |
| `Informe_TurbiSense_Unidad_III.docx` | Copia del informe que debe actualizarse al cerrar las pruebas. |
| `IoT_Informe_Actualizado_Real_vs_Simulado.docx` | Avance original y procedencia de evidencias históricas. |
| `dataset_fisico_1800_auditado.csv` | Datos de las tres sesiones físicas declaradas. |
| Carpeta `Paquete_analisis_ADC_IoT_U2` | Código y resultados de la evaluación predictiva a un segundo. |
| Fotografías originales y capturas de APK | Evidencia aportada por el equipo. |

Estos materiales no están necesariamente versionados. En la computadora donde se elaboró el informe, la entrega está en `.local/informe/entrega/Informe_TurbiSense_Unidad_III.docx`; los datos y el paquete de análisis se encontraron en Descargas. **`.local/` está excluida de Git y no llegará a otro equipo al clonar.** Transferir los archivos necesarios por un medio acordado, sin incluir secretos.

Huella SHA-256 del CSV auditado revisado:

```text
7aa6271288f06fdf2dbaa5d886aba622f40d1b7fa58b013b5acc28679beb2518
```

Si falta un archivo indispensable, solicitarlo. No reconstruir mediciones ni predicciones faltantes para hacer coincidir los números del informe.

## 3. Estado técnico que se debe verificar al comenzar

Las siguientes observaciones corresponden a la versión de referencia; pueden haber cambiado.

| Área | Archivos principales | Observación |
| --- | --- | --- |
| Firmware | `firmware_esp32/firmware_esp32.ino`, `sensors.cpp`, `config.h.example`, `ntp_helper.*` | ADC, voltaje, temperatura y publicación MQTT. Intervalo nominal de la plantilla: 4 s, configurable. |
| Backend y simulador | `virtual_simulator/simulator.py` | Recibe telemetría, aplica reglas, persiste y envía comandos. |
| Datos | `database/01_schema.sql`, `database/02_esp32.sql` | Esquema base y ampliación para ADC, procedencia y calibración. |
| Seguridad | `deploy/auth/` | Autenticación y autorización MQTT mediante MySQL. |
| Panel web | `mobile/index.html`, `mobile/app.js`, `mobile/styles.css` | Interfaz web de TurbiSense. |
| APK | `mobile-rn/App.tsx`, `mobile-rn/src/` | Tendencia EMA y valores de estudio históricos en la interfaz. |
| Despliegue | `docker-compose.yml`, `.env.example`, `scripts/` | Cinco servicios Docker sobre un anfitrión. |

### Hallazgos relevantes

- El CSV contiene 1800 filas: 600 por sesión S1, S2 y S3; NTU nulas y ausencia de calibración nefelométrica.
- Todas las filas del CSV están en `ALERTA`, incluidas las de S1, rotulada como agua limpia.
- El backend puede evaluar alertas con una estimación teórica cuando no hay NTU calibradas. Los umbrales no están validados como criterio de mantenimiento.
- El backend puede inferir procedencia física por el nombre del dispositivo o la presencia de ADC. Eso no certifica origen físico.
- El backend sustituye ciertas temperaturas físicas inválidas por 25 °C sin una bandera de imputación separada.
- La tendencia en vivo utiliza EMA con α = 0,3. Mostrar cifras históricas de Ridge no equivale a ejecutar el modelo entrenado.
- `SIMULATE_PHYSICAL_NODE=false` es el valor por defecto; verificarlo antes de adquirir datos físicos.
- El firmware físico publica con PubSubClient y QoS 0; el simulador publica con QoS 1. No atribuir QoS 1 al recorrido físico completo.
- La comprobación del 30/11/2026 verificó HTTP 200 del panel, seis recursos disponibles, doce mensajes JSON de nodos virtuales y aumento de doce filas en MySQL durante una ventana breve. No fue un nuevo ensayo físico ni una prueba de entrega del 100 %.

### Puertos del despliegue de referencia

| Servicio | Puerto del anfitrión → contenedor |
| --- | --- |
| MQTT TCP | `1883 → 1883` |
| MQTT WebSocket | `8084 → 8083` |
| Consola EMQX | `18084 → 18083` |
| MySQL | `3307 → 3306` |
| phpMyAdmin | `8080 → 80` |
| Panel web | `8086 → 80` |

## 4. Orden de ejecución

1. Revisar el estado actual y proteger datos existentes.
2. Corregir trazabilidad, tratamiento de datos inválidos y lógica de alertas.
3. Desplegar en los servidores que se usarán en la evaluación.
4. Ejecutar nuevos ensayos físicos y la comparación manual–IoT.
5. Cerrar la evaluación predictiva con datos reservados.
6. Repetir pruebas funcionales y de acceso sobre la versión definitiva.
7. Actualizar el informe y sus índices con los resultados efectivamente obtenidos.

La preparación de scripts, migraciones y fichas puede adelantarse. Las tareas que requieren hardware, personas o equipos adicionales deben coordinarse con el responsable humano.

## 5. Trabajo A: trazabilidad e integridad de las mediciones

### Cambios necesarios

- Incorporar un identificador único por evento. Una opción es `device_id + boot_id + sequence`, con identificador de arranque que evite colisiones al reiniciar.
- Definir cuándo aumenta el contador y registrar por separado adquisición, intento de publicación y resultado local de la biblioteca.
- Incorporar tiempo de captura, recepción e inserción con resolución suficiente y una convención explícita de zona horaria, preferiblemente UTC para intercambio.
- Registrar estado de sincronización y desfase conocido. Si los relojes no son comparables, no calcular latencia entre ellos.
- Persistir los identificadores junto con los valores brutos y los estados de validez.
- Conservar temperatura inválida como tal; cualquier valor corregido o sustituido debe estar separado y marcado.
- Identificar explícitamente origen real y simulado. No usar únicamente palabras como `FISICO` en el nombre como criterio de clasificación.
- Mantener NTU de referencia nulas cuando no exista calibración. Una bandera de simulación no representa calibración de un instrumento real.

### Precauciones de implementación

- Añadir una migración incremental; no borrar datos ni volúmenes para aplicar el esquema.
- Revisar el tamaño del JSON y los buffers del firmware/MQTT al agregar campos.
- Detectar errores de escritura de forma explícita: no ocultar pérdida de campos nuevos mediante una inserción de compatibilidad sin trazabilidad.
- Mantener compatibilidad documentada con mensajes anteriores y diferenciar su calidad de registro.

### Ensayo y evidencia

Propuesta inicial: observar diez minutos con el dispositivo físico y guardar logs de adquisición/publicación, recepción y filas persistidas. Correlacionar eventos únicos y cuantificar ausencias y repeticiones.

Informar el denominador exacto: eventos adquiridos, intentos de publicación o envíos aceptados localmente. Un retorno positivo de la biblioteca no acredita recepción remota; una fila exportada no prueba cuántos eventos se emitieron.

**Aceptación:** un evento puede seguirse entre registros; se reportan conteos y sus límites; las correcciones de datos y la procedencia son distinguibles. Si no se logra sincronización, la latencia queda sin estimación válida.

Referencia técnica: [MQTT 3.1.1, OASIS](https://docs.oasis-open.org/mqtt/mqtt/v3.1.1/os/mqtt-v3.1.1-os.html).

## 6. Trabajo B: corregir y validar las alertas

### Comportamiento objetivo

Separar al menos:

- Estado de comunicación: conectado, sin datos recientes o desconectado.
- Diagnóstico del dispositivo: lectura válida, falla de sonda, saturación u otra condición comprobable.
- Advertencia óptica: desviación que motiva revisar el recipiente o el sensor.

La advertencia óptica no debe presentarse como potabilidad ni como orden de limpieza automáticamente validada.

### Procedimiento

1. Obtener una referencia estable del sensor y recipiente en condiciones documentadas.
2. Seleccionar umbral y persistencia temporal con sesiones de ajuste. La elección debe quedar justificada; no fijar un valor arbitrario para obtener el resultado deseado.
3. Congelar esa configuración antes de validar. No reajustar con los mismos eventos usados para reportar desempeño.
4. Evaluar nuevas preparaciones: condición de referencia, incorporación de partículas y retorno a la condición de referencia.
5. Probar por separado desconexión de sonda u otra falla identificable.
6. Registrar intervención y resultado con una observación independiente: fotografía, condición preparada, hora y responsable. Definir antes qué cuenta como evento y como alerta correcta.

Propuesta para el piloto: tres preparaciones independientes por condición. La serie de lecturas de una preparación no equivale a cientos de réplicas experimentales.

### Datos que se deben entregar

Por evento: sesión, recipiente, preparación, condición esperada, hora, configuración de alerta, respuesta del sistema, diagnóstico de sensor e incidencias. Documentar volumen, cantidad añadida y posición del sensor cuando se hayan medido realmente.

Contabilizar alertas correctas, falsas alertas y eventos omitidos. No calcular sensibilidad o especificidad sin una referencia y unidades de evaluación defendibles. Si solo se valida detección de un cambio óptico, conservar ese alcance: no afirmar eficacia de mantenimiento.

**Aceptación:** las condiciones estables no quedan sistemáticamente en alerta; fallas de hardware y cambios ópticos se distinguen; el desempeño y los errores están documentados sobre eventos de validación.

## 7. Trabajo C: comparación manual–IoT real

### Tareas comparables

| Tarea | Procedimiento manual | Procedimiento IoT |
| --- | --- | --- |
| Registrar una lectura | Leer el mismo instrumento y anotar el valor. | Capturarlo y guardarlo automáticamente. |
| Consultar un historial | Buscar diez lecturas en un registro manual disponible. | Consultar las lecturas equivalentes mediante el sistema. |

Confirmar primero que el flujo IoT permite realizar la consulta definida; si no, completar la función o definir otra tarea verificable antes de medir.

### Protocolo propuesto

- Comenzar con diez pares por tarea: veinte comparaciones. Justificar posteriormente el alcance del piloto según variabilidad y condiciones de ejecución.
- Definir de antemano inicio, fin y criterio de éxito de cada tarea.
- Usar el mismo dato o una tarea de dificultad equivalente en cada par.
- Alternar el orden manual/IoT para reducir aprendizaje y registrar quién realiza cada tarea.
- Medir tiempos reales en segundos. Registrar errores e intentos fallidos; no sustituirlos por valores favorables.
- Identificar participante y sesión para no tratar repeticiones dependientes como observaciones independientes.

### Ficha mínima

```text
pair_id, session_id, participant_id, task, execution_order,
manual_seconds, iot_seconds, manual_success, iot_success,
incident, evidence_file
```

Analizar diferencias pareadas y seleccionar un contraste compatible con el diseño y la dependencia observada. No aplicar automáticamente una prueba por disponer de dos columnas numéricas.

**Aceptación:** existen pares reales, protocolo y datos brutos; la tabla antes/después puede completarse con resultados observados. No usar S1–S3 como sustituto de esta comparación ni incorporar el CSV sintético del avance como evidencia empírica.

Este ensayo evalúa el proceso de monitoreo. Ahorro de agua, costos o frecuencia de limpieza solo se concluyen si también se midieron.

## 8. Trabajo D: cerrar el componente inteligente

### Resolver los dos experimentos existentes

| Experimento | Estado y alcance |
| --- | --- |
| ADC del siguiente segundo | Paquete con código y predicciones disponible. Partición 70/15/15 dentro de cada sesión; 265 ejemplos de prueba. |
| ADC cinco registros hacia adelante | Resultado histórico del avance: entrenamiento S1+S2 y prueba S3. Faltan en el paquete revisado su código y predicciones completos. Cinco registros no significan necesariamente cinco segundos. |

En el ensayo a un segundo, los errores globales recalculados fueron:

| Método | MAE ADC | RMSE ADC | R² |
| --- | --- | --- | --- |
| Persistencia | 2,5547 | 3,5581 | 0,9972 |
| Ridge | 3,7504 | 4,6277 | 0,9953 |

Ridge no superó globalmente a persistencia en ese protocolo. No modificar esa conclusión para favorecer la presentación del proyecto.

### Trabajo pendiente

1. Elegir el protocolo principal y justificar el horizonte. El de un segundo dispone de artefactos verificables, pero su utilidad operacional debe explicarse.
2. Reservar sesiones nuevas para prueba; todo el entrenamiento y ajuste debe preceder temporalmente a esa prueba.
3. Ajustar filtros, escalado, hiperparámetros y umbrales utilizando únicamente datos permitidos para desarrollo. No seleccionar decisiones con el conjunto final de prueba.
4. Comparar todos los métodos sobre los mismos objetivos. Incluir persistencia y reportar errores globales y por sesión.
5. Conservar datos, código, versiones, configuración, predicciones y métricas. No cruzar ventanas entre sesiones; documentar su construcción y posible superposición.
6. Interpretar el resultado aunque no haya mejora. Un resultado negativo documentado es admisible; no garantiza cumplimiento total de la rúbrica.

Si se presentará IA operativa dentro del sistema, guardar el modelo y su preprocesamiento e implementar inferencia en el backend. Probar su salida y mostrarla diferenciada de la EMA en las interfaces. Si se mantiene offline, declararlo expresamente y no describirlo como inferencia en vivo.

**Aceptación:** protocolo único principal, prueba posterior reservada, resultados reproducibles y alcance correctamente declarado. El contraste exploratorio anterior de Wilcoxon no se convierte en confirmatorio: sus bloques no garantizan independencia.

Referencia metodológica: [Hyndman y Athanasopoulos, evaluación de pronósticos y validación temporal](https://otexts.com/fpp3/toolbox.html).

## 9. Trabajo E: infraestructura distribuida

Distribución propuesta para cumplir el criterio de tres servidores separados:

| Servidor | Funciones |
| --- | --- |
| 1 | EMQX: broker MQTT y acceso de clientes. |
| 2 | MySQL: persistencia y tablas de control de acceso que correspondan. |
| 3 | Backend y alojamiento del panel web. |

La APK y el ESP32 actúan como clientes. No es necesario contratar servicios por defecto: evaluar primero equipos del grupo disponibles en una red común.

### Pasos técnicos

- Identificar anfitriones y direcciones reales; no inventar IP ni credenciales en la documentación.
- Separar configuraciones de despliegue, sin asumir que la red puente de un Compose se extiende entre computadoras.
- Reconfigurar conexiones del backend, del broker a MySQL y de los clientes web/APK/ESP32 según el rol de cada servidor.
- Preparar respaldos y migración; comprobar acceso y persistencia antes de retirar el entorno anterior.
- Restringir accesos de administración y base a los equipos y funciones necesarios.
- Repetir el recorrido físico completo tras el traslado y registrar versión y configuración utilizadas.

**Aceptación:** diagrama e inventario de tres servidores, servicios identificables en cada uno y comunicación comprobada entre ellos. Cinco contenedores en una computadora no prueban esa separación. Si se utilizarán máquinas virtuales en un solo equipo, confirmar la interpretación del docente antes de dar por cumplido el criterio.

Referencia: [Docker, diferencia entre contenedores y máquinas virtuales](https://docs.docker.com/learn/content/what-is-a-container/).

## 10. Trabajo F: pruebas y seguridad sobre la versión definitiva

### Pruebas funcionales mínimas propuestas

| Caso | Comprobación | Evidencia |
| --- | --- | --- |
| F1. Adquisición física | Lectura del ESP32 recibida y presentada correctamente. | Log del dispositivo, mensaje y captura de interfaz. |
| F2. Persistencia trazable | Evento identificado almacenado con valores y procedencia correctos. | Identificador común y consulta de la fila. |
| F3. Recuperación | Desconexión y recuperación de la comunicación con comportamiento documentado. | Secuencia temporal, estado visible y recepción posterior. |
| F4. Tratamiento de condiciones | Cambio óptico y falla del sensor diferenciados según criterios previamente definidos. | Bitácora, mensajes y estados observados. |

Para cada caso guardar: ID, requisito asociado, versión, fecha, condición inicial, entrada/estímulo, pasos, resultado esperado, resultado observado, conclusión e incidencias.

Los cuatro controles de seguridad documentados que se deben verificar son:

1. **Autenticación:** identidad válida admitida; contraseña incorrecta, usuario inexistente o ausencia de credenciales tratados según configuración.
2. **ACL:** publicación y suscripción permitidas en su alcance y rechazadas fuera de él.
3. **Denegación por defecto:** una operación sin permiso aplicable no queda autorizada implícitamente.
4. **Permisos mínimos del broker en MySQL:** acreditar los privilegios efectivos de su cuenta de consulta, diferenciándola de la cuenta de escritura del backend.

Repetir los tres casos antiguos de autorización inconclusos. El receptor usado para observar una publicación debe estar autorizado; distinguir rechazo del envío y rechazo de la suscripción. Un Client ID diferente al operativo no demuestra una colisión con la sesión real. No tomar únicamente «el mensaje no llegó» como prueba de la causa.

TLS/WSS, credenciales por nodo y restricción de interfaces administrativas son mejoras recomendadas del despliegue. No afirmar que ya están aplicadas si solo existe la propuesta. La rúbrica pide controles aplicados; la aceptación de su clasificación corresponde al docente.

**Aceptación:** al menos cuatro casos de software ejecutados y cuatro controles aplicados con evidencia interpretable. No sumar pruebas históricas y actuales como si fueran una única tasa de eficiencia del 100 %.

## 11. Trabajo G: cierre del informe y paquete de evidencias

### Fotografías y archivos

- Montaje final completo: ESP32, sensores, divisor y alimentación.
- Posición de las sondas en el recipiente de ensayo y configuración utilizada.
- Fotografías identificadas por sesión y evento cuando formen parte del protocolo.
- CSV originales de nuevas sesiones, bitácoras, registros de pruebas y resultados predictivos.
- Topología definitiva con servidores y direcciones; capturas web/APK asociadas a la versión ensayada.

Conservar datos brutos y sus huellas. Si se generan copias corregidas, documentar cada transformación. Revisar capturas para no divulgar secretos.

### Actualizaciones del Word

| Sección | Actualización necesaria |
| --- | --- |
| Materiales y métodos | Montaje final, participantes, preparaciones, protocolos, umbrales, identificadores y análisis realmente utilizados. |
| Resultados | Valores por indicador, comparación manual–IoT, evaluación de alertas, trazabilidad, modelo y pruebas definitivas. |
| Arquitectura e infraestructura | Despliegue que realmente se evaluó; separar propuesta y ejecución. |
| Discusión | Interpretar resultados y errores; conservar limitaciones que no se hayan resuelto. |
| Conclusiones | Responder a cada objetivo con evidencia; distinguir capacidad implementada de beneficio medido. |
| Anexos | Fotografías finales, instrumentos, datos, trazabilidad y pruebas. |
| Índices y referencias | Actualizar campos y páginas; comprobar que cada cita corresponde a su fuente. |

Mantener el diseño del Word de avance: carátula, escudo, A4, tipografía, márgenes y jerarquía de títulos. Trabajar en una copia y revisar todas las páginas después de actualizar campos.

**Aceptación:** las celdas pendientes se sustituyen solo cuando existe medición; los resultados nuevos tienen archivos de respaldo y no se exagera su alcance. Una limitación no resuelta permanece visible, aunque impida declarar cumplimiento completo.

## 12. Checklist de cierre

- [ ] Materiales de referencia y datos disponibles para el compañero.
- [ ] Versión, configuración y estado inicial registrados.
- [ ] Migraciones y trazabilidad comprobadas sin perder datos anteriores.
- [ ] Lecturas inválidas, sustituciones y procedencia diferenciadas.
- [ ] Regla de advertencia óptica definida con datos de ajuste.
- [ ] Alertas y diagnósticos evaluados con eventos nuevos e independientes.
- [ ] Comparación manual–IoT real con fichas y tiempos observados.
- [ ] Entrega de eventos cuantificada con denominador explícito.
- [ ] Latencia medida con relojes comparables, o limitación conservada.
- [ ] Evaluación predictiva principal reproducible y con prueba posterior reservada.
- [ ] IA operativa demostrada, o alcance offline expresamente declarado.
- [ ] Tres servidores separados comprobados según el criterio aceptado por el docente.
- [ ] Al menos cuatro pruebas funcionales de la versión definitiva documentadas.
- [ ] Al menos cuatro controles de seguridad aplicados y comprobados.
- [ ] Fotografías del montaje final y datos originales organizados.
- [ ] Resultados, discusión y conclusiones actualizados sin inventar beneficios.
- [ ] Índices de Word actualizados y todas las páginas revisadas.

## 13. Instrucción sugerida para el agente de IA del compañero

```text
Lee PLAN_CIERRE_INFORME_U3.md y las instrucciones aplicables del repositorio.
Contrasta el estado actual con la versión de referencia; no presupongas que
los hallazgos siguen vigentes ni que las tareas marcadas pendientes ya se ejecutaron.

Trabaja en el cierre técnico y documental autorizado por el responsable.
Antes de modificar, revisa cambios locales, identifica dependencias y concreta
qué puedes resolver con código y qué requiere hardware, personas o servidores.
Avanza en lo que no dependa de información faltante. Solicita al responsable
solo los archivos, decisiones o acciones físicas que sean necesarios.

Implementa cambios compatibles y migraciones que conserven los datos.
No borres volúmenes, no expongas secretos y no publiques cambios remotos sin
autorización correspondiente. Distingue ensayos propuestos, simulados,
históricos y físicos realmente ejecutados.

Para cada tarea informa: cambios, pruebas realizadas, evidencia, limitaciones
y estado. No marques una tarea como terminada por disponer solo del script.
No inventes mediciones, fotografías, eventos, p-valores ni beneficios.
Conserva resultados desfavorables y compara la predicción con persistencia.

Al terminar actualiza el informe sobre una copia conservando su formato,
recalcula índices y revisa todas sus páginas. Entrega también una relación
de los archivos que respaldan cada resultado y de lo que siga pendiente.
```
