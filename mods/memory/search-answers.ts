// Recorded answers for recall-answers.test.ts, as JSON: one store of three sessions, asked the same through each fork's
// own SessionSearch.search. `building`: before the index was built; `first` and `rest`: a search's two pages;
// `alone`: one session's matches; `none`: a word no turn holds; `list`: no query.

/** The fork that answers a search under `results` and a list under `sessions`. */
export const SPLIT = `{
  "building": {
    "results": [],
    "index": {
      "status": "building",
      "processed": 0,
      "total": 6
    }
  },
  "first": {
    "results": [
      {
        "sessionID": "ses_c",
        "title": "Walrus child",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 11:59",
        "parentID": "ses_a",
        "matches": [
          {
            "type": "title",
            "time": "2026-11-20 12:00",
            "snippet": "Walrus child"
          }
        ]
      },
      {
        "sessionID": "ses_a",
        "title": "Walrus migration plan",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 12:00",
        "matches": [
          {
            "type": "title",
            "time": "2026-11-20 12:00",
            "snippet": "Walrus migration plan"
          },
          {
            "messageID": "msg_a2",
            "type": "user",
            "time": "2026-11-20 12:00",
            "snippet": "second walrus note"
          },
          {
            "messageID": "msg_a1",
            "type": "user",
            "time": "2026-11-20 12:00",
            "snippet": "first walrus note"
          }
        ]
      }
    ],
    "next": 2
  },
  "rest": {
    "results": [
      {
        "sessionID": "ses_b",
        "title": "General notes",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 11:59",
        "matches": [
          {
            "messageID": "msg_b2",
            "type": "assistant",
            "time": "2026-11-20 12:00",
            "snippet": "only walrus here"
          }
        ]
      }
    ]
  },
  "alone": {
    "results": [
      {
        "sessionID": "ses_a",
        "title": "Walrus migration plan",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 12:00",
        "matches": [
          {
            "type": "title",
            "time": "2026-11-20 12:00",
            "snippet": "Walrus migration plan"
          },
          {
            "messageID": "msg_a2",
            "type": "user",
            "time": "2026-11-20 12:00",
            "snippet": "second walrus note"
          }
        ]
      }
    ],
    "next": 2
  },
  "none": {
    "results": []
  },
  "list": {
    "sessions": [
      {
        "sessionID": "ses_a",
        "title": "Walrus migration plan",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 12:00",
        "messageCount": 2,
        "compactionCount": 0
      },
      {
        "sessionID": "ses_b",
        "title": "General notes",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 11:59",
        "messageCount": 1,
        "compactionCount": 0
      },
      {
        "sessionID": "ses_c",
        "title": "Walrus child",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 11:59",
        "parentID": "ses_a",
        "messageCount": 0,
        "compactionCount": 0
      }
    ],
    "next": null
  }
}`

/** The fork that answers both under `items`. */
export const UNIFIED = `{
  "building": {
    "partial": true,
    "index": {
      "status": "building",
      "processed": 0,
      "total": 6
    },
    "items": []
  },
  "first": {
    "next": 2,
    "items": [
      {
        "sessionID": "ses_c",
        "title": "Walrus child",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 11:59",
        "parentID": "ses_a",
        "matches": [
          {
            "type": "title",
            "time": "2026-11-20 12:00",
            "snippet": "Walrus child"
          }
        ]
      },
      {
        "sessionID": "ses_a",
        "title": "Walrus migration plan",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 12:00",
        "matches": [
          {
            "type": "title",
            "time": "2026-11-20 12:00",
            "snippet": "Walrus migration plan"
          },
          {
            "messageID": "msg_a2",
            "type": "user",
            "time": "2026-11-20 12:00",
            "snippet": "second walrus note"
          },
          {
            "messageID": "msg_a1",
            "type": "user",
            "time": "2026-11-20 12:00",
            "snippet": "first walrus note"
          }
        ]
      }
    ]
  },
  "rest": {
    "items": [
      {
        "sessionID": "ses_b",
        "title": "General notes",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 11:59",
        "matches": [
          {
            "messageID": "msg_b2",
            "type": "assistant",
            "time": "2026-11-20 12:00",
            "snippet": "only walrus here"
          }
        ]
      }
    ]
  },
  "alone": {
    "next": 2,
    "items": [
      {
        "sessionID": "ses_a",
        "title": "Walrus migration plan",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 12:00",
        "matches": [
          {
            "type": "title",
            "time": "2026-11-20 12:00",
            "snippet": "Walrus migration plan"
          },
          {
            "messageID": "msg_a2",
            "type": "user",
            "time": "2026-11-20 12:00",
            "snippet": "second walrus note"
          }
        ]
      }
    ]
  },
  "none": {
    "items": []
  },
  "list": {
    "next": null,
    "items": [
      {
        "sessionID": "ses_a",
        "title": "Walrus migration plan",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 12:00",
        "messageCount": 2,
        "compactionCount": 0
      },
      {
        "sessionID": "ses_b",
        "title": "General notes",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 11:59",
        "messageCount": 1,
        "compactionCount": 0
      },
      {
        "sessionID": "ses_c",
        "title": "Walrus child",
        "directory": "/project",
        "created": "2026-11-20 12:00",
        "updated": "2026-11-20 11:59",
        "parentID": "ses_a",
        "messageCount": 0,
        "compactionCount": 0
      }
    ]
  }
}`
