// Entry point bundled by esbuild into public/vendor/hljs.js (npm run build:vendor).
// "common" covers ~40 mainstream languages; the extras below match the
// EXT_LANG map in public/app.js.
import hljs from 'highlight.js/lib/common';
import powershell from 'highlight.js/lib/languages/powershell';
import dos from 'highlight.js/lib/languages/dos';
import dart from 'highlight.js/lib/languages/dart';
import elixir from 'highlight.js/lib/languages/elixir';
import scala from 'highlight.js/lib/languages/scala';
import gradle from 'highlight.js/lib/languages/gradle';
import dockerfile from 'highlight.js/lib/languages/dockerfile';

hljs.registerLanguage('powershell', powershell);
hljs.registerLanguage('dos', dos);
hljs.registerLanguage('dart', dart);
hljs.registerLanguage('elixir', elixir);
hljs.registerLanguage('scala', scala);
hljs.registerLanguage('gradle', gradle);
hljs.registerLanguage('dockerfile', dockerfile);

export default hljs;
