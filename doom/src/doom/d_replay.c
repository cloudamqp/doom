//
// Copyright(C) 2026 84codes AB
//
// This program is free software; you can redistribute it and/or
// modify it under the terms of the GNU General Public License
// as published by the Free Software Foundation; either version 2
// of the License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU General Public License for more details.
//
// DESCRIPTION:
//     Replays of network games. The host records its game in segments of
//     two minutes: the game as it is at the start of one, see
//     P_ArchiveSnapshot, and every tic's moves from there. A segment plays
//     on its own, so a replay starts anywhere in no time, and the one being
//     recorded goes out every 30 s, for those who watch a running game a
//     little behind. The page or native/broker.c publishes them.
//
//     A segment, its numbers big-endian:
//
//       "DQRP"          4 bytes
//       version         1 byte
//       players         1 byte, the most in the game at once so far
//       start           4 bytes, the tic of the snapshot
//       tics            4 bytes, how many follow it
//       settings        5 bytes: deathmatch, nomonsters, fast, respawn and
//                       timelimit
//       player names    8 of 30 bytes, zero padded
//       snapshot size   4 bytes, then the snapshot
//       the tics        each a byte of who is in the game, then the move of
//                       each of them as it differs from their one before,
//                       see NET_WriteTiccmdDiff
//
//     web/js/protocol.js reads the header too.
//

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef __EMSCRIPTEN__
#include <emscripten.h>
#else
#define EMSCRIPTEN_KEEPALIVE
#include "broker.h"
#endif

#include "d_loop.h"
#include "d_main.h"
#include "d_replay.h"
#include "doomstat.h"
#include "g_game.h"
#include "i_system.h"
#include "i_timer.h"
#include "i_video.h"
#include "m_argv.h"
#include "m_menu.h"
#include "m_misc.h"
#include "net_client.h"
#include "net_packet.h"
#include "net_structrw.h"
#include "p_saveg.h"
#include "s_sound.h"
#include "z_zone.h"

#define MAGIC "DQRP"
#define VERSION 1
#define NAMES_AT 19
#define SNAPSHOT_AT (NAMES_AT + MAXPLAYERS * MAXPLAYERNAME + 4)
// In a snapshot: skill, episode, map and who is in the game, as in a save
#define SNAPSHOT_GAME (SAVESTRINGSIZE + VERSIONSIZE)

#define SEGMENT_TICS (120 * TICRATE)
#define PUBLISH_TICS (30 * TICRATE)
// Or sooner when it gets this big: gzipped, a segment has to fit in a
// message, which brokers take up to 256 KB of
#define SEGMENT_BYTES (256 * 1024)

// What peers check moves with, see G_Ticker
extern byte consistancy[MAXPLAYERS][BACKUPTICS];

#define MAX_SPEED 8
// When frames come late, a frame catches up this many tics at most
#define MAX_FRAME_TICS 64

static char *Path(const char *dir, const char *file)
{
    static char path[256];

    M_snprintf(path, sizeof(path), "%s%s%s", dir, DIR_SEPARATOR_S, file);

    return path;
}

static char *SegmentPath(const char *dir, int n)
{
    char file[16];

    M_snprintf(file, sizeof(file), "%d", n);

    return Path(dir, file);
}

static int Int32(const byte *p) { return (p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]; }

//
// Recording
//

#ifdef __EMSCRIPTEN__
EM_JS_DEPS(d_replay, "$UTF8ToString");
EM_JS(void, Published, (int segment, const char *path), { Module.onReplay?.(segment, UTF8ToString(path)); });
#else
#define Published Broker_Replay
#endif

static const char *record_dir;
static int record_segment = -1;
static int record_start;
static int record_tics;
static int published_tics;
static byte *record_snapshot;
static int record_snapshot_size;
// The moves of the segment so far, NULL between segments
static net_packet_t *record_moves;
static ticcmd_t record_last[MAXPLAYERS];
static char record_names[MAXPLAYERS][MAXPLAYERNAME];
static int most_players;

// Writes the segment so far for the page to publish
static void Publish(void)
{
    const char *path = SegmentPath(record_dir, record_segment);
    net_packet_t *header = NET_NewPacket(SNAPSHOT_AT);
    boolean written;
    FILE *file;
    int i, j;

    // Players keep their names in the replay once they have left
    for (i = 0; i < MAXPLAYERS; ++i) {
        if (playeringame[i] && net_client_wait_data.player_names[i][0] != '\0') {
            M_StringCopy(record_names[i], net_client_wait_data.player_names[i], MAXPLAYERNAME);
        }
    }

    for (i = 0; i < 4; ++i) NET_WriteInt8(header, MAGIC[i]);
    NET_WriteInt8(header, VERSION);
    NET_WriteInt8(header, most_players);
    NET_WriteInt32(header, record_start);
    NET_WriteInt32(header, record_tics);
    NET_WriteInt8(header, deathmatch);
    NET_WriteInt8(header, nomonsters);
    NET_WriteInt8(header, fastparm);
    NET_WriteInt8(header, respawnparm);
    NET_WriteInt8(header, timelimit);
    for (i = 0; i < MAXPLAYERS; ++i) {
        for (j = 0; j < MAXPLAYERNAME; ++j) NET_WriteInt8(header, record_names[i][j]);
    }
    NET_WriteInt32(header, record_snapshot_size);

    file = fopen(path, "wb");
    written = file != NULL && fwrite(header->data, 1, header->len, file) == header->len &&
              fwrite(record_snapshot, 1, record_snapshot_size, file) == record_snapshot_size &&
              fwrite(record_moves->data, 1, record_moves->len, file) == record_moves->len;
    written = (file == NULL || fclose(file) == 0) && written;
    NET_FreePacket(header);

    // The game goes on without its replay
    if (!written) {
        fprintf(stderr, "Could not write the replay to %s\n", path);
        return;
    }

    published_tics = record_tics;
    Published(record_segment, path);
}

// A segment from the tic that runs next
static void StartSegment(void)
{
    const char *path = Path(record_dir, "snapshot.dsg");

    ++record_segment;
    record_start = gametic + 1;
    G_SaveSnapshot(path, record_start);
    record_snapshot_size = M_ReadFile(path, &record_snapshot);
    remove(path);

    record_moves = NET_NewPacket(SEGMENT_BYTES);
    record_tics = published_tics = 0;
    memset(record_last, 0, sizeof(record_last));
}

static void EndSegment(void)
{
    Z_Free(record_snapshot);
    NET_FreePacket(record_moves);
    record_moves = NULL;
}

static void FinishRecording(void)
{
    if (record_moves != NULL && record_tics > published_tics) Publish();
}

void D_StartRecording(void)
{
    int i = M_CheckParmWithArgs("-recordreplay", 1);

    if (i <= 0) return;

    record_dir = myargv[i + 1];
    M_MakeDirectory(record_dir);
    I_AtExit(FinishRecording, false);
}

void D_RecordMoves(void)
{
    net_ticdiff_t diff;
    ticcmd_t cmd;
    int count = 0;
    byte mask = 0;
    int i;

    if (record_moves == NULL) return;

    for (i = 0; i < MAXPLAYERS; ++i) {
        if (playeringame[i]) {
            mask |= 1 << i;
            ++count;
        }
    }

    if (count > most_players) most_players = count;

    NET_WriteInt8(record_moves, mask);

    for (i = 0; i < MAXPLAYERS; ++i) {
        if (!playeringame[i]) continue;

        // Peers check each other's moves with it: a replay fills it in from
        // the game, see NextTic
        cmd = players[i].cmd;
        cmd.consistancy = 0;
        NET_TiccmdDiff(&record_last[i], &cmd, &diff);
        NET_WriteTiccmdDiff(record_moves, &diff, false);
        record_last[i] = cmd;
    }

    ++record_tics;
}

void D_RecordTicEnd(void)
{
    // Between levels there is more to the game than a snapshot has
    boolean can_start = gamestate == GS_LEVEL && gameaction == ga_nothing;

    if (record_dir == NULL) return;

    if (record_moves != NULL) {
        if (can_start && (record_tics >= SEGMENT_TICS || record_moves->len >= SEGMENT_BYTES)) {
            Publish();
            EndSegment();
        }
        else if (record_tics - published_tics >= PUBLISH_TICS) {
            Publish();
        }
    }

    if (record_moves == NULL && can_start) StartSegment();
}

//
// Playback
//

typedef struct {
    byte *data;
    int size;
    int start;
    int tics;
    int moves; // where the tics are
} segment_t;

static const char *replay_dir;
// The segment whose tics run, -1 before the first
static int segment = -1;
static segment_t current;
static net_packet_t reader;
static ticcmd_t last[MAXPLAYERS];

static int speed = 1;
static int seek_tic = -1;
// Of tics that are due, in thousandths
static int due;
static int last_ms;

static void Damaged(void) { I_Error("doom: 7, the replay is damaged"); }

// Segment n of the replay, false while there is none
static boolean ReadSegment(int n, segment_t *seg)
{
    const char *path = SegmentPath(replay_dir, n);

    if (!M_FileExists(path)) return false;

    seg->size = M_ReadFile(path, &seg->data);

    if (seg->size < SNAPSHOT_AT || memcmp(seg->data, MAGIC, 4) != 0 || seg->data[4] != VERSION) Damaged();

    seg->start = Int32(seg->data + 6);
    seg->tics = Int32(seg->data + 10);
    seg->moves = SNAPSHOT_AT + Int32(seg->data + SNAPSHOT_AT - 4);

    if (seg->moves < SNAPSHOT_AT + SNAPSHOT_GAME + 3 + MAXPLAYERS || seg->moves > seg->size) Damaged();

    return true;
}

static long FileSize(const char *path)
{
    FILE *file = fopen(path, "rb");
    long size;

    if (file == NULL) return -1;

    size = M_FileLength(file);
    fclose(file);

    return size;
}

// Who is who, for the status bar and the page, see G_Watching
static void Names(const segment_t *seg)
{
    char *name;
    int i;

    for (i = 0; i < MAXPLAYERS; ++i) {
        name = net_client_wait_data.player_names[i];
        memcpy(name, seg->data + NAMES_AT + i * MAXPLAYERNAME, MAXPLAYERNAME);
        name[MAXPLAYERNAME - 1] = '\0';
    }
}

// The tics of segment n run from here on, the game is where it starts
static void Continue(int n, segment_t *seg)
{
    if (segment >= 0) Z_Free(current.data);

    segment = n;
    current = *seg;
    reader.data = current.data;
    reader.len = reader.alloced = current.size;
    reader.pos = current.moves;
    memset(last, 0, sizeof(last));
    Names(&current);
}

// The game as segment n starts
static void Enter(int n, segment_t *seg)
{
    const char *path = Path(replay_dir, "snapshot.dsg");
    int watched = displayplayer;

    // Before the level tells whom the spectator watches
    Names(seg);

    if (!M_WriteFile(path, seg->data + SNAPSHOT_AT, seg->moves - SNAPSHOT_AT)) {
        I_Error("Could not write %s", path);
    }

    gametic = G_LoadSnapshot(path);
    remove(path);

    if (gametic != seg->start) Damaged();

    Continue(n, seg);

    // The spectator watches whom they did, if that player is still there
    if (playeringame[watched] && watched != displayplayer) G_WatchPlayer(watched);
}

// The segment that runs, published again with more tics
static boolean Grow(void)
{
    segment_t seg;

    if (FileSize(SegmentPath(replay_dir, segment)) <= current.size || !ReadSegment(segment, &seg)) {
        return false;
    }

    if (seg.start != current.start || seg.moves != current.moves || seg.tics <= current.tics) {
        Z_Free(seg.data);
        return false;
    }

    Z_Free(current.data);
    current = seg;
    reader.data = current.data;
    reader.len = reader.alloced = current.size;
    Names(&current);

    return true;
}

// More tics, false while none have come
static boolean MoreTics(void)
{
    segment_t next;

    if (Grow()) return true;

    if (!ReadSegment(segment + 1, &next)) return false;

    // The next segment goes on from here, or from later when the end of
    // this one never came
    if (next.start == gametic) {
        Continue(segment + 1, &next);
    }
    else if (next.start > gametic) {
        Enter(segment + 1, &next);
    }
    else {
        Z_Free(next.data);
        return false;
    }

    return gametic < current.start + current.tics;
}

static boolean NextTic(ticcmd_t *cmds, boolean *ingame)
{
    net_ticdiff_t diff;
    unsigned int mask;
    int i;

    if (gametic >= current.start + current.tics && !MoreTics()) return false;

    if (!NET_ReadInt8(&reader, &mask)) Damaged();

    for (i = 0; i < MAXPLAYERS; ++i) {
        ingame[i] = (mask >> i) & 1;
        memset(&cmds[i], 0, sizeof(cmds[i]));

        if (!ingame[i]) continue;

        if (!NET_ReadTiccmdDiff(&reader, &diff, false)) Damaged();

        NET_TiccmdPatch(&last[i], &diff, &cmds[i]);
        last[i] = cmds[i];

        // Peers check each other's moves with it, see G_Ticker. They passed.
        if (cmds[i].lookfly != TICCMD_FILLED) cmds[i].consistancy = consistancy[i][gametic % BACKUPTICS];
    }

    return true;
}

// The last segment that starts at tic or before, the first if none does
static int SegmentAt(int tic)
{
    byte header[14];
    FILE *file;
    size_t len;
    int n;

    for (n = 0; (file = fopen(SegmentPath(replay_dir, n + 1), "rb")) != NULL; ++n) {
        len = fread(header, 1, sizeof(header), file);
        fclose(file);

        if (len < sizeof(header) || Int32(header + 6) > tic) break;
    }

    return n;
}

static void Seek(int tic)
{
    ticcmd_t cmds[NET_MAXPLAYERS];
    boolean ingame[NET_MAXPLAYERS];
    segment_t seg;
    int n = SegmentAt(tic);

    // Ahead in the segment that runs, the tics run on from here
    if ((n != segment || tic < gametic) && ReadSegment(n, &seg)) Enter(n, &seg);

    // The tics in between run unheard
    S_SetSfxVolume(0);

    while (gametic < tic && NextTic(cmds, ingame)) {
        D_RunTic(cmds, ingame);
        ++gametic;
    }

    S_SetSfxVolume(sfxVolume * 8);
}

boolean D_StartReplay(void)
{
    int i = M_CheckParmWithArgs("-playreplay", 1);
    segment_t first;
    const byte *game;

    if (i <= 0) return false;

    replay_dir = myargv[i + 1];

    if (!ReadSegment(0, &first)) I_Error("doom: 7, the replay is gone");

    // The game's settings, as LoadGameSettings in d_net.c has them for
    // its players
    deathmatch = first.data[14];
    nomonsters = first.data[15];
    fastparm = first.data[16];
    respawnparm = first.data[17];
    timelimit = first.data[18];

    game = first.data + SNAPSHOT_AT + SNAPSHOT_GAME;
    startskill = game[0];
    startepisode = game[1];
    startmap = game[2];

    for (i = 0; i < MAXPLAYERS; ++i) playeringame[i] = game[3 + i];

    Z_Free(first.data);

    // A spectator of a network game, without the network
    netgame = drone = true;
    consoleplayer = 0;
    ticdup = 1;

    return true;
}

boolean D_PlayingReplay(void) { return replay_dir != NULL; }

void D_ReplayFrame(void)
{
    ticcmd_t cmds[NET_MAXPLAYERS];
    boolean ingame[NET_MAXPLAYERS];
    segment_t first;
    int now = I_GetTimeMS();
    int tics;

    I_StartTic();
    D_ProcessEvents();
    M_Ticker();

    if (segment < 0) {
        // Before a spectator is told whom it watches, as when a game starts
        printf("doom: 10, game started\n");
        ReadSegment(0, &first);
        Enter(0, &first);
        last_ms = now;
    }

    if (seek_tic >= 0) {
        Seek(seek_tic);
        seek_tic = -1;
        due = 0;
    }

    // -singletics: as fast as it goes, and Doom ends with the replay
    if (singletics) {
        tics = 1;
    }
    else {
        due += (now - last_ms) * TICRATE * speed;
        tics = due / 1000;
        due -= tics * 1000;
        if (tics > MAX_FRAME_TICS) tics = MAX_FRAME_TICS;
    }

    last_ms = now;

    while (tics-- > 0) {
        if (!NextTic(cmds, ingame)) {
            // Nothing to catch up on once more comes
            due = 0;
            if (singletics) I_Quit();
            break;
        }

        D_RunTic(cmds, ingame);
        ++gametic;
    }
}

// The page's controls

// 1 for the pace of the game, 0 to pause
EMSCRIPTEN_KEEPALIVE void D_ReplaySpeed(int new_speed) { speed = new_speed < 0 ? 0 : new_speed > MAX_SPEED ? MAX_SPEED : new_speed; }

EMSCRIPTEN_KEEPALIVE void D_ReplaySeek(int tic) { seek_tic = tic < 0 ? 0 : tic; }

EMSCRIPTEN_KEEPALIVE int D_ReplayTic(void) { return gametic; }
