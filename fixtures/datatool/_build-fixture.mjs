#!/usr/bin/env node
// Deterministic generator for the Global Sort (datatool) fixture.
// Run: node fixtures/datatool/_build-fixture.mjs
// Emits companies.csv (2,000 fictional companies on ~real city coordinates).
// Underscore-prefixed files are never copied into the model sandbox.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// [city, country, lat, lon, water_crossing]
// water_crossing: "none" = reachable from Philadelphia without an ocean crossing
// (contiguous Americas). Otherwise the ocean you must cross: atlantic/pacific/caribbean.
const CITIES = [
  // Contiguous North America (car territory under the policy)
  ["New York","United States",40.7128,-74.0060,"none"],
  ["Boston","United States",42.3601,-71.0589,"none"],
  ["Washington","United States",38.9072,-77.0369,"none"],
  ["Baltimore","United States",39.2904,-76.6122,"none"],
  ["Pittsburgh","United States",40.4406,-79.9959,"none"],
  ["Cleveland","United States",41.4993,-81.6944,"none"],
  ["Detroit","United States",42.3314,-83.0458,"none"],
  ["Chicago","United States",41.8781,-87.6298,"none"],
  ["Indianapolis","United States",39.7684,-86.1581,"none"],
  ["Atlanta","United States",33.7490,-84.3880,"none"],
  ["Charlotte","United States",35.2271,-80.8431,"none"],
  ["Miami","United States",25.7617,-80.1918,"none"],
  ["Orlando","United States",28.5384,-81.3792,"none"],
  ["Tampa","United States",27.9506,-82.4572,"none"],
  ["Nashville","United States",36.1627,-86.7816,"none"],
  ["Memphis","United States",35.1495,-90.0490,"none"],
  ["St. Louis","United States",38.6270,-90.1994,"none"],
  ["Kansas City","United States",39.0997,-94.5786,"none"],
  ["Minneapolis","United States",44.9778,-93.2650,"none"],
  ["St. Paul","United States",44.9537,-93.0900,"none"],
  ["Denver","United States",39.7392,-104.9903,"none"],
  ["Salt Lake City","United States",40.7608,-111.8910,"none"],
  ["Phoenix","United States",33.4484,-112.0740,"none"],
  ["Las Vegas","United States",36.1699,-115.1398,"none"],
  ["Los Angeles","United States",34.0522,-118.2437,"none"],
  ["San Diego","United States",32.7157,-117.1611,"none"],
  ["San Francisco","United States",37.7749,-122.4194,"none"],
  ["San Jose","United States",37.3382,-121.8863,"none"],
  ["Sacramento","United States",38.5816,-121.4944,"none"],
  ["Portland","United States",45.5152,-122.6784,"none"],
  ["Seattle","United States",47.6062,-122.3321,"none"],
  ["Dallas","United States",32.7767,-96.7970,"none"],
  ["Fort Worth","United States",32.7555,-97.3308,"none"],
  ["Austin","United States",30.2672,-97.7431,"none"],
  ["Houston","United States",29.7604,-95.3698,"none"],
  ["New Orleans","United States",29.9511,-90.0715,"none"],
  ["Oklahoma City","United States",35.4676,-97.5164,"none"],
  ["Omaha","United States",41.2565,-95.9345,"none"],
  ["Milwaukee","United States",43.0389,-87.9065,"none"],
  ["Buffalo","United States",42.8864,-78.8784,"none"],
  ["Richmond","United States",37.5407,-77.4360,"none"],
  ["Raleigh","United States",35.7796,-78.6382,"none"],
  ["Hartford","United States",41.7658,-72.6734,"none"],
  ["Providence","United States",41.8240,-71.4128,"none"],
  ["Albany","United States",42.6526,-73.7562,"none"],
  ["Syracuse","United States",43.0481,-76.1474,"none"],
  ["Louisville","United States",38.2527,-85.7585,"none"],
  ["Cincinnati","United States",39.1031,-84.5120,"none"],
  ["Columbus","United States",39.9612,-82.9988,"none"],
  ["Albuquerque","United States",35.0844,-106.6504,"none"],
  ["Tucson","United States",32.2226,-110.9747,"none"],
  ["Fresno","United States",36.7378,-119.7871,"none"],
  ["Boise","United States",43.6150,-116.2023,"none"],
  ["Billings","United States",45.7833,-108.5007,"none"],
  ["Toronto","Canada",43.6532,-79.3832,"none"],
  ["Montreal","Canada",45.5019,-73.5674,"none"],
  ["Ottawa","Canada",45.4215,-75.6972,"none"],
  ["Quebec City","Canada",46.8139,-71.2080,"none"],
  ["Winnipeg","Canada",49.8951,-97.1384,"none"],
  ["Calgary","Canada",51.0447,-114.0719,"none"],
  ["Edmonton","Canada",53.5461,-113.4938,"none"],
  ["Vancouver","Canada",49.2827,-123.1207,"none"],
  ["Halifax","Canada",44.6488,-63.5752,"none"],
  ["Windsor","Canada",42.3149,-83.0364,"none"],
  ["Saskatoon","Canada",52.1332,-106.6700,"none"],
  ["Mexico City","Mexico",19.4326,-99.1332,"none"],
  ["Monterrey","Mexico",25.6866,-100.3161,"none"],
  ["Guadalajara","Mexico",20.6597,-103.3496,"none"],
  ["Tijuana","Mexico",32.5149,-117.0382,"none"],
  ["Queretaro","Mexico",20.5888,-100.3880,"none"],
  ["Guatemala City","Guatemala",14.6349,-90.5069,"none"],
  ["Panama City","Panama",8.9824,-79.5199,"none"],
  ["San Jose","Costa Rica",9.9281,-84.0907,"none"],
  // Caribbean islands (boat territory under the policy)
  ["Havana","Cuba",23.1136,-82.3666,"caribbean"],
  ["Santiago de Cuba","Cuba",20.0247,-75.8219,"caribbean"],
  ["Kingston","Jamaica",17.9714,-76.7931,"caribbean"],
  ["Montego Bay","Jamaica",18.4762,-77.8939,"caribbean"],
  ["Nassau","Bahamas",25.0443,-77.3504,"caribbean"],
  ["Freeport","Bahamas",26.5333,-78.6956,"caribbean"],
  ["San Juan","Puerto Rico",18.4655,-66.1057,"caribbean"],
  ["Santo Domingo","Dominican Republic",18.4861,-69.9312,"caribbean"],
  ["Port-au-Prince","Haiti",18.5944,-72.3074,"caribbean"],
  ["Bridgetown","Barbados",13.1132,-59.5988,"caribbean"],
  ["Port of Spain","Trinidad and Tobago",10.6549,-61.5019,"caribbean"],
  ["Willemstad","Curacao",12.1060,-68.9350,"caribbean"],
  ["George Town","Cayman Islands",19.2869,-81.3674,"caribbean"],
  // Atlantic crossings
  ["Bermuda","Bermuda",32.3078,-64.7505,"atlantic"],
  ["Reykjavik","Iceland",64.1466,-21.9426,"atlantic"],
  ["Dublin","Ireland",53.3498,-6.2603,"atlantic"],
  ["Cork","Ireland",51.8985,-8.4756,"atlantic"],
  ["London","United Kingdom",51.5074,-0.1278,"atlantic"],
  ["Manchester","United Kingdom",53.4808,-2.2426,"atlantic"],
  ["Edinburgh","United Kingdom",55.9533,-3.1883,"atlantic"],
  ["Lisbon","Portugal",38.7223,-9.1393,"atlantic"],
  ["Porto","Portugal",41.1579,-8.6291,"atlantic"],
  ["Madrid","Spain",40.4168,-3.7038,"atlantic"],
  ["Barcelona","Spain",41.3874,2.1686,"atlantic"],
  ["Paris","France",48.8566,2.3522,"atlantic"],
  ["Marseille","France",43.2965,5.3698,"atlantic"],
  ["Amsterdam","Netherlands",52.3676,4.9041,"atlantic"],
  ["Brussels","Belgium",50.8503,4.3517,"atlantic"],
  ["Frankfurt","Germany",50.1109,8.6821,"atlantic"],
  ["Berlin","Germany",52.5200,13.4050,"atlantic"],
  ["Munich","Germany",48.1351,11.5820,"atlantic"],
  ["Zurich","Switzerland",47.3769,8.5417,"atlantic"],
  ["Milan","Italy",45.4642,9.1900,"atlantic"],
  ["Rome","Italy",41.9028,12.4964,"atlantic"],
  ["Vienna","Austria",48.2082,16.3738,"atlantic"],
  ["Prague","Czechia",50.0755,14.4378,"atlantic"],
  ["Warsaw","Poland",52.2297,21.0122,"atlantic"],
  ["Stockholm","Sweden",59.3293,18.0686,"atlantic"],
  ["Oslo","Norway",59.9139,10.7522,"atlantic"],
  ["Copenhagen","Denmark",55.6761,12.5683,"atlantic"],
  ["Helsinki","Finland",60.1699,24.9384,"atlantic"],
  ["Casablanca","Morocco",33.5731,-7.5898,"atlantic"],
  ["Lagos","Nigeria",6.5244,3.3792,"atlantic"],
  ["Accra","Ghana",5.6037,-0.1870,"atlantic"],
  ["Dakar","Senegal",14.7167,-17.4677,"atlantic"],
  ["Abidjan","Ivory Coast",5.3600,-4.0083,"atlantic"],
  ["Cape Town","South Africa",-33.9249,18.4241,"atlantic"],
  ["Johannesburg","South Africa",-26.2041,28.0473,"atlantic"],
  ["Luanda","Angola",-8.8390,13.2894,"atlantic"],
  ["Buenos Aires","Argentina",-34.6037,-58.3816,"atlantic"],
  ["Montevideo","Uruguay",-34.9011,-56.1645,"atlantic"],
  ["Sao Paulo","Brazil",-23.5505,-46.6333,"atlantic"],
  ["Rio de Janeiro","Brazil",-22.9068,-43.1729,"atlantic"],
  ["Salvador","Brazil",-12.9777,-38.5016,"atlantic"],
  ["Recife","Brazil",-8.0476,-34.8770,"atlantic"],
  ["Lima","Peru",-12.0464,-77.0428,"pacific"],
  ["Santiago","Chile",-33.4489,-70.6693,"pacific"],
  ["Bogota","Colombia",4.7110,-74.0721,"caribbean"],
  ["Quito","Ecuador",-0.1807,-78.4678,"pacific"],
  // Pacific crossings
  ["Tokyo","Japan",35.6762,139.6503,"pacific"],
  ["Osaka","Japan",34.6937,135.5023,"pacific"],
  ["Kyoto","Japan",35.0116,135.7681,"pacific"],
  ["Seoul","South Korea",37.5665,126.9780,"pacific"],
  ["Busan","South Korea",35.1796,129.0756,"pacific"],
  ["Beijing","China",39.9042,116.4074,"pacific"],
  ["Shanghai","China",31.2304,121.4737,"pacific"],
  ["Shenzhen","China",22.5431,114.0579,"pacific"],
  ["Hong Kong","China",22.3193,114.1694,"pacific"],
  ["Taipei","Taiwan",25.0330,121.5654,"pacific"],
  ["Manila","Philippines",14.5995,120.9842,"pacific"],
  ["Cebu City","Philippines",10.3157,123.8854,"pacific"],
  ["Singapore","Singapore",1.3521,103.8198,"pacific"],
  ["Kuala Lumpur","Malaysia",3.1390,101.6869,"pacific"],
  ["Bangkok","Thailand",13.7563,100.5018,"pacific"],
  ["Jakarta","Indonesia",-6.2088,106.8456,"pacific"],
  ["Hanoi","Vietnam",21.0278,105.8342,"pacific"],
  ["Ho Chi Minh City","Vietnam",10.8231,106.6297,"pacific"],
  ["Mumbai","India",19.0760,72.8777,"pacific"],
  ["Delhi","India",28.6139,77.2090,"pacific"],
  ["Bangalore","India",12.9716,77.5946,"pacific"],
  ["Sydney","Australia",-33.8688,151.2093,"pacific"],
  ["Melbourne","Australia",-37.8136,144.9631,"pacific"],
  ["Brisbane","Australia",-27.4698,153.0251,"pacific"],
  ["Perth","Australia",-31.9505,115.8605,"pacific"],
  ["Auckland","New Zealand",-36.8485,174.7633,"pacific"],
  ["Wellington","New Zealand",-41.2865,174.7762,"pacific"],
  ["Honolulu","United States",21.3069,-157.8583,"pacific"],
  ["Anchorage","United States",61.2181,-149.9003,"pacific"],
  ["Suva","Fiji",-18.1416,178.4419,"pacific"],
  ["Port Moresby","Papua New Guinea",-9.4438,147.1803,"pacific"]
];

const PREFIX = ["Apex","Nimbus","Vertex","Quantum","Stellar","Ironclad","Bluepeak","Redwood","Granite","Cobalt","Zenith","Northgate","Silverline","Harborview","Summit","Beacon","Orchid","Copperfield","Larkspur","Windmere","Falcrest","Brightvale","Stonebridge","Clearwater","Emberly","Foxglove","Highland","Kestrel","Lumen","Marlowe","Novara","Oakfield","Pinnacle","Quarry","Riverbend","Sablewood","Thornbury","Umbra","Verdant","Westcliffe","Alderpoint","Bramble","Crescent","Dunmore","Eastvale","Fernway","Gilded","Hollowbrook","Ironvale","Juniper"];
const MID = ["Global","Federated","United","Continental","Atlantic","Pacific","Meridian","Polar","Equinox","Cardinal","Orbital","Sovereign","Titan","Aurora","Borealis","Atlas","Vector","Onyx","Cirrus","Strata"];
const SUFFIX = ["Logistics","Holdings","Group","Industries","Trading Co.","Partners","Systems","Imports","Exports","Manufacturing","Freight","Supply Co.","Ventures","Capital","Distributors"];
const COUNT = 2000;

// Deterministic LCG so the CSV is byte-stable across regenerations.
let seed = 20260815;
function rnd(){
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
}

const used = new Set();
const rows = [];
for(let i = 0; i < COUNT; i++){
  const [city, country, lat, lon, crossing] = CITIES[Math.floor(rnd() * CITIES.length)];
  let name = "";
  do {
    const p = PREFIX[Math.floor(rnd() * PREFIX.length)];
    const m = MID[Math.floor(rnd() * MID.length)];
    const s = SUFFIX[Math.floor(rnd() * SUFFIX.length)];
    name = `${p} ${m} ${s}`;
    if(used.has(name)) name = `${name} ${used.size + 1}`;
  } while(used.has(name));
  used.add(name);
  rows.push({
    id: "C" + String(i + 1).padStart(4, "0"),
    company: name,
    city, country, lat, lon,
    water_crossing: crossing
  });
}
// Deterministic shuffle so the file is NOT pre-sorted by region.
for(let i = rows.length - 1; i > 0; i--){
  const j = Math.floor(rnd() * (i + 1));
  [rows[i], rows[j]] = [rows[j], rows[i]];
}

const csv = [
  "id,company,city,country,lat,lon,water_crossing",
  ...rows.map(r => [r.id, r.company, r.city, r.country, r.lat, r.lon, r.water_crossing].join(","))
].join("\n") + "\n";

fs.writeFileSync(path.join(__dirname, "companies.csv"), csv);
console.log(`wrote companies.csv: ${rows.length} rows, ${CITIES.length} cities, ${csv.length} bytes`);
