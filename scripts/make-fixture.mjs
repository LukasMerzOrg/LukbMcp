// Generates a synthetic LUKB Kontoauszug CSV (fake data) for tests.
import fs from "node:fs";
const rows = [ // oldest first: [buchung, valuta, text, debit, credit]
  ["01.10.26","01.10.26","Gutschrift / 3000000001 MUSTER TECH AG BAHNHOFSTRASSE 1 CH 8000 ZUERICH '- - Info - - Lohnzahlung Info: Lohnzahlung",null,"7500.00"],
  ["02.10.26","02.10.26","Belastung Dauerauftrag / 3000000002 Kita Sonnenschein GmbH    Musterdorf Info: Kind Dauerauftrag","1800.00",null],
  ["03.10.26","01.10.26","Warenbezug/Dienstleistung / 3000000003 Bezugsort: Migros M Musterdorf Transaktionsdatum: 01.10.26 / 10:15:00 Karten-Nr.: 4000 XXXX XXXX 1111 Betrag: CHF 84.35","84.35",null],
  ["03.10.26","03.10.26","TWINT Belastung / 3000000004 SBB MOBILE, BERN 03.10.26 / 07:12:00","7.20",null],
  ["04.10.26","02.10.26","Warenbez./Dienstleist. Ausl. / 3000000005 Bezugsort: SOMECLOUD INC. Transaktionsdatum: 02.10.26 / 09:00:00 Karten-Nr.: 4000 XXXX XXXX 1111 Betrag: USD 20.00 Wechselkurs: 1 USD = 0.85 CHF Kursdatum: 02.10.2026","17.00",null],
  ["05.10.26","05.10.26","Vergütung / 3000000006 Krankenkasse Muster AG Hauptstrasse 5 6000 Luzern","450.00",null],
  ["06.10.26","06.10.26","TWINT Überweisung / 3000000007 Max Beispiel '+41790000000 06.10.26 / 12:00:00","25.00",null],
  ["07.10.26","07.10.26","Belastung Dauerauftrag / 3000000008 Geldübertrag CH00 0000 0000 0000 0000 0 Muster Hans","500.00",null],
  ["08.10.26","08.10.26","Vergütung / 3000000009 Musterbank Hypotheken Seestrasse 1 6000 Luzern Info: Hypothekarzins Q4","1250.00",null],
  ["09.10.26","09.10.26","Belastung LSV / 3000000010 LSV ABC01 Viseca Payment Services SA Hagenholzstrasse 56 Postfach 7007 8050 Zuerich Ref: 123","800.00",null],
  ["10.10.26","10.10.26","TWINT Rückvergütung / 3000000011 ZALANDO, BERLIN 10.10.26 / 19:00:00",null,"30.00"],
  ["11.10.26","11.10.26","TWINT Belastung / 3000000012 KLEINER LADEN XY, MUSTERDORF 11.10.26 / 08:00:00","12.50",null],
];
let bal = 1000.00;
const lines = rows.map(([b,v,t,d,c]) => { bal = +(bal - (d?+d:0) + (c?+c:0)).toFixed(2); return [b,v,`"${t}"`,"",d??"",c??"",bal.toFixed(2)].join(";"); });
const out = ["Buchung;Valuta;Buchungstext;Detail;Belastung;Gutschrift;Saldo (CHF)", ...lines.reverse()].join("\n") + "\n";
fs.writeFileSync(new URL("../test/fixtures/lukb-sample.csv", import.meta.url), out);
console.log(out);
