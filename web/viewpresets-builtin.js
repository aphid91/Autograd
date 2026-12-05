// The view presets every visitor starts with (viewpresets.js): listed first,
// loadable, and never deleted or overwritten. Base is also the view a
// first visit opens with (main.js). Exported from the editor's
// View > presets as .view.json and pasted in here; generated, do not
// hand-edit beyond replacing a record wholesale.

export const BUILTIN_VIEW_PRESETS = {
  "Base": {
    "view": {
      "grid": false,
      "ports": true,
      "labels": true,
      "seedTint": true,
      "notes": false,
      "momentum": true,
      "items": true,
      "belts": true,
      "gates": true,
      "gateStatus": false,
      "sources": true,
      "beltStatus": true,
      "beltActive": true,
      "statusGlow": 30,
      "statusGlowTime": true,
      "statusGlowS": 0.5,
      "statusSluggish": 0.5,
      "fps": true,
      "itemText": true,
      "pixelAlpha": 0.54,
      "pixelMax": 29,
      "pixelTextBg": false,
      "layers": false,
      "layersMenu": true,
      "keysStatus": false,
      "simpleView": false,
      "truthiness": true,
      "bg": "#050507",
      "corner": 0.11000000000000001,
      "chevronAlpha": 0.41,
      "bloom": 7.28583859910259e-17,
      "bloomCutoff": 0.3399999999999999,
      "bloomRadius": 2.7,
      "motionBlur": 1,
      "statusFade": 0.85
    },
    "colours": {
      "gateRunning": "#00ff40",
      "gateStarved": "#1d1650",
      "gateBlocked": "#423812",
      "beltMoving": "#22deff",
      "beltEmpty": "#002a34",
      "beltStalled": "#4c4119",
      "gateRunningF": "#0041c0",
      "beltMovingF": "#4b85ff"
    },
    "dev": {
      "forceBuild": false,
      "beltWidth": 1,
      "chevronSize": 1.2500000000000002,
      "overlayWidth": 1,
      "overlayEdge": 1,
      "portScale": 1,
      "portEdge": 1,
      "glyphScale": 1,
      "glyphWeight": 1,
      "emitSize": 1,
      "gridOpacity": 1,
      "ghostAlpha": 0.6,
      "tapMarginPx": 20,
      "lodZoom": 0,
      "lodBeltSolid": 0,
      "lodGrid": 6,
      "lodMarks": 5,
      "keysFollowZoom": false,
      "keysOnTop": true,
      "lodPorts": 8,
      "lodPortEdge": 14,
      "lodChevrons": 10,
      "lodItemDots": 6,
      "itemTextMin": 6,
      "itemTextGood": 10,
      "noteTextMin": 6
    },
    "layers": [
      {
        "id": 0,
        "name": "Background",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 5,
        "name": "Program Counter",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 1.5
      },
      {
        "id": 7,
        "name": "A register",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 2.5
      },
      {
        "id": 13,
        "name": "D register",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 2
      },
      {
        "id": 14,
        "name": "Instruction decode",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 17,
        "name": "Jump logic",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 22,
        "name": "PROM addressing",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 2.5
      },
      {
        "id": 23,
        "name": "ALU",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 24,
        "name": "Cache",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 5
      },
      {
        "id": 25,
        "name": "Main memory",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 5
      },
      {
        "id": 26,
        "name": "Memory addressing",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 27,
        "name": "16x Ring buffer",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 3.5
      },
      {
        "id": 28,
        "name": "32x Register",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 3.5
      },
      {
        "id": 29,
        "name": "Cache controller",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 30,
        "name": "Instruction encode",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 31,
        "name": "Memory controller",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 4
      },
      {
        "id": 33,
        "name": "ALU bypass",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 1
      },
      {
        "id": 34,
        "name": "I/O",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 5
      },
      {
        "id": 35,
        "name": "Burn",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 4.5
      },
      {
        "id": 36,
        "name": "128x Write-once registers",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 3.5
      },
      {
        "id": 37,
        "name": "PROM tree",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 4.5
      },
      {
        "id": 38,
        "name": "Input",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 39,
        "name": "Memory control",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 40,
        "name": "Signal duplicators",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 41,
        "name": "1hot encoder",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 42,
        "name": "Write",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 43,
        "name": "Read output",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 44,
        "name": "Current line ring buffer",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 45,
        "name": "Pattern matching",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 5.5
      },
      {
        "id": 46,
        "name": "Cursor register",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 47,
        "name": "Comp logic",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 48,
        "name": "Match registers",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 49,
        "name": "Comp routing",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 50,
        "name": "DST routing",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 51,
        "name": "address command",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 52,
        "name": "Delimiter duplicator",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 54,
        "name": "duplicate truths",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 1.5
      },
      {
        "id": 55,
        "name": "lf always goes up, 0 down",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 1
      },
      {
        "id": 56,
        "name": "Character count",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 1.5
      },
      {
        "id": 57,
        "name": "Assembly source",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 3.5
      },
      {
        "id": 58,
        "name": "Layer 1",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 59,
        "name": "Match character",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      }
    ],
    "showLabels": true
  },
  "Sisyphus": {
    "view": {
      "grid": false,
      "ports": true,
      "labels": true,
      "seedTint": false,
      "notes": true,
      "momentum": true,
      "items": false,
      "belts": true,
      "gates": true,
      "gateStatus": true,
      "sources": true,
      "beltStatus": true,
      "beltActive": true,
      "statusGlow": 30,
      "statusGlowTime": true,
      "statusGlowS": 0.5,
      "statusSluggish": 0.5,
      "fps": true,
      "itemText": true,
      "pixelAlpha": 0.54,
      "pixelMax": 29,
      "pixelTextBg": false,
      "layers": false,
      "simpleView": true,
      "truthiness": true,
      "bg": "#050507",
      "corner": 0.11000000000000001,
      "chevronAlpha": 0.31999999999999995,
      "bloom": 1.37,
      "bloomCutoff": 0.2999999999999999,
      "bloomRadius": 6,
      "motionBlur": 1,
      "statusFade": 0.85
    },
    "colours": {
      "gateRunning": "#00ff40",
      "gateStarved": "#1d1650",
      "gateBlocked": "#4a3f14",
      "beltMoving": "#22deff",
      "beltEmpty": "#002a34",
      "beltStalled": "#50451b",
      "gateRunningF": "#8d6a00",
      "beltMovingF": "#ff4e00"
    },
    "dev": {
      "forceBuild": false,
      "beltWidth": 1,
      "chevronSize": 1.2500000000000002,
      "overlayWidth": 1,
      "overlayEdge": 1,
      "portScale": 1,
      "portEdge": 1,
      "glyphScale": 1,
      "glyphWeight": 1,
      "emitSize": 1,
      "gridOpacity": 1,
      "ghostAlpha": 0.6,
      "tapMarginPx": 20,
      "lodZoom": 0,
      "lodBeltSolid": 0,
      "lodGrid": 6,
      "lodMarks": 5,
      "lodPorts": 8,
      "lodPortEdge": 14,
      "lodChevrons": 10,
      "lodItemDots": 6,
      "itemTextMin": 6,
      "itemTextGood": 10,
      "noteTextMin": 6
    },
    "layers": [
      {
        "id": 0,
        "name": "Background",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 3,
        "name": "Match character",
        "visible": true,
        "active": true,
        "tint": 0.6,
        "label": 0
      },
      {
        "id": 4,
        "name": "Emit line index of =",
        "visible": true,
        "active": true,
        "tint": 0.6,
        "label": 0
      },
      {
        "id": 5,
        "name": "Layer 1",
        "visible": true,
        "active": true,
        "tint": 0.6,
        "label": 0
      }
    ],
    "showLabels": true
  },
  "Pale": {
    "view": {
      "grid": false,
      "ports": true,
      "labels": true,
      "seedTint": false,
      "notes": false,
      "momentum": true,
      "items": false,
      "belts": true,
      "gates": true,
      "gateStatus": true,
      "sources": true,
      "beltStatus": true,
      "beltActive": true,
      "statusGlow": 30,
      "statusGlowTime": true,
      "statusGlowS": 0.14999999999999997,
      "statusSluggish": 0.5,
      "fps": true,
      "itemText": true,
      "pixelAlpha": 0.8,
      "pixelMax": 29,
      "pixelTextBg": false,
      "layers": false,
      "layersMenu": true,
      "keysStatus": false,
      "simpleView": true,
      "truthiness": true,
      "bg": "#050507",
      "corner": 0.34,
      "chevronAlpha": 0.41,
      "bloom": 0.9800000000000001,
      "bloomCutoff": 0.34,
      "bloomRadius": 7.8500000000000005,
      "motionBlur": 1,
      "statusFade": 0.85
    },
    "colours": {
      "gateRunning": "#c9c9c9",
      "gateStarved": "#1a153f",
      "gateBlocked": "#251f09",
      "beltMoving": "#ff0000",
      "beltEmpty": "#002a34",
      "beltStalled": "#311010",
      "gateRunningF": "#0041c0",
      "beltMovingF": "#4b85ff"
    },
    "dev": {
      "forceBuild": false,
      "beltWidth": 1,
      "chevronSize": 1.2500000000000002,
      "overlayWidth": 1,
      "overlayEdge": 1,
      "portScale": 1,
      "portEdge": 1,
      "glyphScale": 1,
      "glyphWeight": 1,
      "emitSize": 1,
      "gridOpacity": 1,
      "ghostAlpha": 0.6,
      "tapMarginPx": 20,
      "lodZoom": 0,
      "lodBeltSolid": 0,
      "lodGrid": 6,
      "lodMarks": 5,
      "keysFollowZoom": false,
      "keysOnTop": true,
      "lodPorts": 8,
      "lodPortEdge": 14,
      "lodChevrons": 10,
      "lodItemDots": 6,
      "itemTextMin": 6,
      "itemTextGood": 10,
      "noteTextMin": 6
    },
    "layers": [
      {
        "id": 0,
        "name": "Background",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 5,
        "name": "Program Counter",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 1.5
      },
      {
        "id": 7,
        "name": "A register",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 2.5
      },
      {
        "id": 13,
        "name": "D register",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 2
      },
      {
        "id": 14,
        "name": "Instruction decode",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 17,
        "name": "Jump logic",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 22,
        "name": "PROM addressing",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 2.5
      },
      {
        "id": 23,
        "name": "ALU",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 24,
        "name": "Cache",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 5
      },
      {
        "id": 25,
        "name": "Main memory",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 5
      },
      {
        "id": 26,
        "name": "Memory addressing",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 27,
        "name": "16x Ring buffer",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 3.5
      },
      {
        "id": 28,
        "name": "32x Register",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 3.5
      },
      {
        "id": 29,
        "name": "Cache controller",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 30,
        "name": "Instruction encode",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 3.5
      },
      {
        "id": 31,
        "name": "Memory controller",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 4
      },
      {
        "id": 33,
        "name": "ALU bypass",
        "visible": true,
        "active": true,
        "tint": 1,
        "label": 1
      },
      {
        "id": 34,
        "name": "I/O",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 5
      },
      {
        "id": 35,
        "name": "Burn",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 4.5
      },
      {
        "id": 36,
        "name": "128x Write-once registers",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 3.5
      },
      {
        "id": 37,
        "name": "PROM tree",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 4.5
      },
      {
        "id": 38,
        "name": "Input",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 39,
        "name": "Memory control",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 40,
        "name": "Signal duplicators",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 41,
        "name": "1hot encoder",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 42,
        "name": "Write",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 43,
        "name": "Read output",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 44,
        "name": "Current line ring buffer",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 45,
        "name": "Pattern matching",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 5.5
      },
      {
        "id": 46,
        "name": "Cursor register",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 47,
        "name": "Comp logic",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 48,
        "name": "Match registers",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 49,
        "name": "Comp routing",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 50,
        "name": "DST routing",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 51,
        "name": "address command",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 52,
        "name": "Delimiter duplicator",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 54,
        "name": "duplicate truths",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 1.5
      },
      {
        "id": 55,
        "name": "lf always goes up, 0 down",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 1
      },
      {
        "id": 56,
        "name": "Character count",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 1.5
      },
      {
        "id": 57,
        "name": "Assembly source",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 3.5
      },
      {
        "id": 58,
        "name": "Layer 1",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      },
      {
        "id": 59,
        "name": "Match character",
        "visible": true,
        "active": true,
        "tint": 0,
        "label": 0
      }
    ],
    "showLabels": true
  }
};
