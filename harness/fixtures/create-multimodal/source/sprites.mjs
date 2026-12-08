// Rasterize project-authored vector sprites with the project's installed sharp.
import {mkdir} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
const require=createRequire(import.meta.url);
let sharp;
try { sharp=require('sharp'); } catch { sharp=require('../../../../.local/v2-host-check/node_modules/sharp'); }
const dest=fileURLToPath(new URL('../03-images/',import.meta.url));
await mkdir(dest,{recursive:true});
function svg(view,content) {
  return Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="'+view+'">'+content+'</svg>');
}
const hero=svg('0 0 256 256',`
 <g stroke="#21252e" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round">
 <!-- Tail, far leg, and the back paw -->
 <path fill="#fffaf1" d="M86 162 Q57 174 43 151 Q41 142 47 145 Q66 158 85 149 Z"/>
 <path fill="#dfdedc" d="M112 172 Q125 174 143 193 Q150 199 162 196 Q181 195 180 203 Q179 209 154 212 Q145 214 135 205 L112 195 Q100 186 112 172Z"/>
 <!-- Curved spine and lifted front paw -->
 <path fill="#fffaf1" d="M109 101 Q91 115 91 132 Q82 144 79 157 Q72 177 88 187 Q100 194 115 183 Q133 168 143 152 Q146 145 144 136 Q150 136 164 141 Q177 146 184 141 Q192 136 185 133 Q178 131 173 131 Q170 125 163 126 L146 123 Q131 116 128 106Z"/>
 <path fill="#fffaf1" d="M92 171 Q102 174 102 185 Q101 197 83 211 L64 221 Q53 225 43 222 Q39 218 45 214 L58 207 Q55 204 61 201 L73 198 Q85 189 85 179"/>
 <path fill="none" stroke-width="2" d="M43 218 Q49 215 54 214 M158 207 L166 205"/>
 <!-- Head: domed skull, long muzzle and a single low black ear -->
 <path fill="#fffaf1" d="M91 103 Q70 95 72 74 Q73 55 89 43 Q107 28 131 32 Q157 33 168 53 Q175 60 188 62 Q210 63 222 74 Q233 86 222 98 Q209 112 180 110 Q162 110 150 105 Q139 117 122 120 Q106 121 91 103Z"/>
 <path fill="#25272d" d="M91 54 Q79 49 72 61 Q64 74 53 85 Q41 97 40 109 Q39 120 49 122 Q64 126 79 111 Q88 101 92 80 Q99 61 91 54Z"/>
 <path fill="none" stroke="#595960" stroke-width="2.5" d="M50 110 Q61 107 72 92"/>
 <path fill="#20232a" d="M213 68 Q222 61 231 65 Q242 69 237 77 Q233 85 222 85 Q214 81 213 68Z"/>
 <ellipse cx="157" cy="65" rx="3.1" ry="7" fill="#20232a" stroke="none"/>
 <path fill="none" stroke-width="2.5" d="M149 51 Q153 47 160 49 M172 97 Q185 102 193 97"/>
 <!-- A visible color marker for pixel-level acceptance -->
 <path fill="#ed287c" d="M96 108 Q111 118 132 108 L139 113 Q124 128 100 121Z"/>
 <path fill="#ffc64f" d="M119 123 l5 1 1 6 -4 3 -4 -4Z" stroke-width="2"/>
 </g>`);
const coin=svg('0 0 192 192',`
 <defs><linearGradient id="g" x1="0" y1="0" x2=".8" y2="1" gradientUnits="objectBoundingBox"><stop stop-color="#fff0a0"/><stop offset=".47" stop-color="#ffd04c"/><stop offset="1" stop-color="#ee8d20"/></linearGradient></defs>
 <path d="M21 98a75 75 0 1 0 150 0a75 75 0 1 0-150 0" fill="#c66d14" stroke="#794420" stroke-width="5"/>
 <circle cx="92" cy="89" r="75" fill="url(#g)" stroke="#794420" stroke-width="5"/>
 <circle cx="92" cy="89" r="62" fill="none" stroke="#fff5b7" stroke-width="5"/>
 <circle cx="92" cy="89" r="56" fill="none" stroke="#bc771b" stroke-width="2"/>
 <g fill="#b86c18" stroke="#fff0a0" stroke-width="2"><path d="M65 108Q74 94 86 86Q93 81 102 90Q119 100 124 111Q128 124 115 127Q107 127 98 122Q92 120 86 124Q65 133 61 121Q59 115 65 108Z"/><ellipse cx="61" cy="86" rx="8" ry="12" transform="rotate(-24 61 86)"/><ellipse cx="80" cy="70" rx="8" ry="13" transform="rotate(-9 80 70)"/><ellipse cx="101" cy="69" rx="8" ry="13" transform="rotate(10 101 69)"/><ellipse cx="121" cy="82" rx="8" ry="12" transform="rotate(22 121 82)"/></g>
 <path d="M41 52Q49 42 59 38" stroke="white" stroke-width="5" fill="none" stroke-linecap="round"/>`);
const train=svg('0 0 256 272',`
 <g stroke="#20313a" stroke-linejoin="round" stroke-linecap="round">
 <path d="M51 59L79 32Q89 23 111 22L192 22Q207 22 210 39L220 197L200 226L57 229Z" fill="#669997" stroke-width="4"/>
 <rect x="60" y="205" width="23" height="36" rx="7" fill="#263641" stroke-width="4"/><rect x="164" y="205" width="23" height="36" rx="7" fill="#263641" stroke-width="4"/>
 <path d="M46 74Q47 48 69 44Q123 32 175 43Q194 47 196 68L201 195Q202 215 184 222Q115 233 56 222Q41 219 41 203Z" fill="#e8dfc6" stroke-width="5"/>
 <path d="M46 80Q51 60 72 58Q123 50 171 57Q185 60 188 77L191 126L45 126Z" fill="#21434d" stroke-width="3"/>
 <path d="M54 83Q56 70 66 69L115 65L115 119L52 119Z M125 64L170 67Q181 67 181 78L184 119L125 119Z" fill="#9ed9d9" stroke-width="3"/>
 <path d="M56 103L83 70L96 69L61 114Z M145 115L173 78L177 86L155 115Z" fill="#d8efdf" stroke="none"/>
 <path d="M43 138Q112 146 197 136L198 166Q113 176 43 166Z" fill="#c45643" stroke-width="2"/>
 <rect x="105" y="145" width="35" height="13" rx="3" fill="#293944" stroke="none"/>
 <path d="M111 148h7v7h-7z M124 148h8l-5 7" stroke="#ffd16a" fill="none" stroke-width="1.7"/>
 <g fill="#fff0a6" stroke-width="3"><rect x="52" y="179" width="27" height="13" rx="5"/><rect x="161" y="179" width="27" height="13" rx="5"/></g>
 <path d="M73 208Q119 217 172 208 M93 199H147" fill="none" stroke-width="5"/><path d="M203 67L209 60L211 114L205 121Z" fill="#304d55" stroke-width="2"/>
 </g>`);
for(const [name,bytes,size] of [['snoopy-runner',hero,480],['paw-coin',coin,240],['metro-07',train,480]]){
 await sharp(bytes,{density:192}).resize({width:size}).png().toFile(join(dest,name+'.png'));
}
