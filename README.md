# Ampero Preset Studio

Web local en TypeScript para describir un sonido de guitarra, revisarlo por chat y descargar un `.prst` para Hotone Ampero Mini. El modelo propone una receta JSON; el servidor la valida y genera el preset. El editor oficial se usa para la importación. La aplicación no controla la pedalera.

## Arranque en Windows

Requiere Node.js **24.2 o posterior**. En PowerShell, desde esta carpeta:

```powershell
npm ci
npm start
```

Abre <http://127.0.0.1:4317>, selecciona **Codex** o **Claude** y pulsa **Iniciar sesión**. El servidor local inicia el flujo oficial del CLI y abre el navegador. Usa **ChatGPT** para Codex o tu **cuenta de Claude** para Claude Code, no una API key. Si el CLI ya tiene sesión, la web la detecta. La disponibilidad de cada modelo depende del plan y los límites de tu cuenta.

Si el navegador no se abre o el proveedor pide completar el flujo en la terminal, pulsa **Cancelar inicio** y, una vez cancelado, ejecuta `npm run codex:login` o `npm run claude:login`. Al terminar, vuelve a la página y pulsa **Actualizar estado**. `npm run codex:status` y `npm run claude:status` comprueban la conexión desde la terminal. Claude Code puede aplicar políticas administradas; si hay una configuración MCP administrada, Studio no genera para evitar usar herramientas no previstas.

### Plantilla personal

La plantilla no se distribuye con el repositorio. Exporta un **preset individual** desde tu Ampero Mini Editor y guárdalo como `presets/base.prst`. La versión actual admite la variante de 510 bytes probada con `guns.prst`. Para preparar una plantilla compatible:

- Usa **Marshell 800** en AMP, **UK Trad 4×12**, **UK Green 4×12** o **Black Twin 2×12** en CAB, **Mag Eko** en DLY e **Izumi** en RVB (DLY y RVB pueden estar apagados).
- Deja **FX1**, **NR** y **EQ** apagados y conserva el orden de fábrica: FX1 → FX2 → AMP → NR → CAB → EQ → FX3 → DLY → RVB. Usa un nombre corto de hasta diez caracteres ASCII.
- Guarda el preset en el editor antes de exportarlo. Si ya tienes `guns.prst`, basta con `Copy-Item "$HOME\Downloads\guns.prst" .\presets\base.prst`.

**Generar preset de prueba** permite comprobar la descarga con la configuración inicial, sin iniciar sesión. En **Guitarra y pastillas**, puedes indicar, por ejemplo, «Telecaster, single-coil del puente». Prueba «Quiero un fuzz seco tipo Old Scratch Blues de Jack White» y después «Dale menos ganancia sin perder el ataque». El chat conserva el objetivo y la guitarra al afinar el sonido; **Nuevo tono** empieza otra receta sin arrastrar la anterior y conserva tu guitarra. Importa el resultado en una ranura de usuario libre y confirma los bloques en Ampero Mini Editor antes de tocar a volumen bajo.

## Publicación en GitHub

Puedes publicar el código para que cada persona clone el repositorio, lo ejecute en su ordenador y autorice su propia cuenta. **No funciona como web estática en GitHub Pages**: necesita el servidor Node y los CLI en el mismo ordenador del usuario. No expongas el servidor por red ni compartas tu sesión. Los `.prst`, archivos de entorno y directorios de credenciales locales están excluidos por `.gitignore`.

## Alcance de la versión 0.3

- Un ampli fijo (**Marshell 800**) con seis controles; tres pantallas de fábrica, dos micros y cortes de frecuencia.
- **FX2** antes del ampli: Green Drive, fuzz Big Pie o Face Fuzz, o el compresor Comprosso. **FX3** después de la pantalla: chorus Aozora o trémolo Pulser. También admite delay **Mag Eko** y mezcla de reverb **Izumi**. El chat activa solo los bloques que aportan al objetivo.
- Sin wah, IR de usuario, asignación de pedales, edición de bancos ni control del resto de bloques. Solo la variante `.prst` individual de 510 bytes comprobada con `guns.prst`, en el orden de bloques de fábrica y con FX1, NR y EQ apagados en la plantilla. La plantilla local no se sube ni se modifica y está excluida del repositorio.
- Se envían al proveedor seleccionado la petición, la receta anterior cuando corresponde, la descripción de guitarra y pastillas, el resumen del objetivo y hasta cuatro mensajes anteriores. No se envían binarios ni credenciales. El estudio no guarda la conversación en disco; las credenciales se quedan bajo el control del CLI oficial.

## Validación local

```powershell
npm run typecheck
npm test
npm run build
```

`npm start` también compila el cliente. `PORT` permite elegir otro puerto si 4317 está ocupado.
