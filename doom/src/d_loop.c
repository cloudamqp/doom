//
// Copyright(C) 1993-1996 Id Software, Inc.
// Copyright(C) 2005-2014 Simon Howard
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
//     Main loop code.
//

#include <stdlib.h>
#include <string.h>

#include "d_event.h"
#include "d_loop.h"
#include "d_ticcmd.h"
#include "debug.h"

#include "i_system.h"
#include "i_timer.h"
#include "i_video.h"

#include "m_argv.h"
#include "m_fixed.h"
#include "m_misc.h"

#include "net_client.h"
#include "net_common.h"
#include "net_gui.h"
#include "net_io.h"
#include "net_loop.h"
#include "net_query.h"
#include "net_server.h"
#include "net_mqtt.h"
#include "z_zone.h"

// The complete set of data for a particular tic.

typedef struct {
    ticcmd_t cmds[NET_MAXPLAYERS];
    boolean ingame[NET_MAXPLAYERS];
} ticcmd_set_t;

//
// gametic is the tic about to (or currently being) run
// maketic is the tic that hasn't had control made for it yet
// recvtic is the latest tic received from the server.
//
// a gametic cannot be run until ticcmds are received for it
// from all players.
//

static ticcmd_set_t ticdata[BACKUPTICS];

// The index of the next tic to be made (with a call to BuildTiccmd).

static int maketic;

// The number of complete tics received from the server so far.

static int recvtic;

// The number of tics that have been run (using RunTic) so far.

int gametic;

// When set to true, a single tic is run each time TryRunTics() is called.
// This is used for -timedemo mode.

boolean singletics = false;

// How many players this process plays when it is not in a network game:
// one, or with bots that play each other, the first few
int local_players = 1;

// Index of the local player.

static int localplayer;

// Used for original sync code.

static int skiptics = 0;

// Reduce the bandwidth needed by sampling game input less and transmitting
// less.  If ticdup is 2, sample half normal, 3 = one third normal, etc.
// 1 until the game's settings say: tics may come in before them.

int ticdup = 1;

// Amount to offset the timer for game sync.

fixed_t offsetms;

// Use new client syncronisation code

static boolean new_sync = true;

// Callback functions for loop code.

static loop_interface_t *loop_interface = NULL;

// Current players in the multiplayer game.
// This is distinct from playeringame[] used by the game code, which may
// modify playeringame[] when playing back multiplayer demos.

static boolean local_playeringame[NET_MAXPLAYERS];

// Joining a running game: the game comes from the host, see
// D_RequestSnapshot, then the tics run until they catch up, before this
// player makes any of their own.

typedef enum {
    JOIN_NONE,
    JOIN_LOADING,
    JOIN_CATCHING_UP,
} join_state_t;

static join_state_t join_state = JOIN_NONE;
static int join_start_ms;

// How long the game takes to arrive at most
#define JOIN_TIMEOUT_MS 60000

// How far ahead of the game a player who joined starts to make tics: the
// tics there are on their way already, and the server made up ours. The
// server goes on making them up until our first is there in time.
#define JOIN_LEAD 8

// The first tic this player made after joining
static int first_made_tic;

// Players who join this game, waiting for it as it is at the tic they join
typedef struct {
    int tic;
    net_addr_t *addr;
} snapshot_request_t;

static snapshot_request_t snapshot_requests[MAXNETNODES];
static int num_snapshot_requests;

// Requested player class "sent" to the server on connect.
// If we are only doing a single player game then this needs to be remembered
// and saved in the game settings.

static int player_class;

// 35 fps clock adjusted by offsetms milliseconds

static int GetAdjustedTime(void)
{
    int time_ms;

    time_ms = I_GetTimeMS();

    if (new_sync) {
        // Use the adjustments from net_client.c only if we are
        // using the new sync mode.

        time_ms += (offsetms / FRACUNIT);
    }

    return (time_ms * TICRATE) / 1000;
}

static boolean BuildNewTic(void)
{
    int gameticdiv;
    ticcmd_t cmd;
    int i;

    gameticdiv = gametic / ticdup;

    I_StartTic();
    loop_interface->ProcessEvents();

    // Always run the menu

    loop_interface->RunMenu();

    if (drone || join_state != JOIN_NONE) {
        // In drone mode, do not generate any ticcmds. Nor while joining.

        return false;
    }

    if (new_sync) {
        // If playing single player, do not allow tics to buffer
        // up very far

        if (!net_client_connected && maketic - gameticdiv > 2) return false;

        // Never go more than ~450ms ahead. Chocolate Doom allows ~200ms,
        // which a player across the world with some jitter runs out of,
        // and the game slows down for everyone.

        if (maketic - gameticdiv > 16) return false;
    }
    else {
        if (maketic - gameticdiv >= 5) return false;
    }

    // printf ("mk:%i ",maketic);
    memset(&cmd, 0, sizeof(ticcmd_t));
    loop_interface->BuildTiccmd(&cmd, maketic);

    if (net_client_connected) {
        NET_CL_SendTiccmd(&cmd, maketic);
    }

    ticdata[maketic % BACKUPTICS].cmds[localplayer] = cmd;
    ticdata[maketic % BACKUPTICS].ingame[localplayer] = true;

    for (i = 0; !net_client_connected && i < local_players; ++i) {
        ticdata[maketic % BACKUPTICS].ingame[i] = true;
    }

    ++maketic;

    return true;
}

//
// NetUpdate
// Builds ticcmds for console player,
// sends out a packet
//
int lasttime;

void NetUpdate(void)
{
    int nowtime;
    int newtics;
    int i;

    // If we are running with singletics (timing a demo), this
    // is all done separately.

    if (singletics) return;

    // Run network subsystems

    NET_CL_Run();
    NET_SV_Run();

    // check time
    nowtime = GetAdjustedTime() / ticdup;
    newtics = nowtime - lasttime;

    lasttime = nowtime;

    if (skiptics <= newtics) {
        newtics -= skiptics;
        skiptics = 0;
    }
    else {
        skiptics -= newtics;
        newtics = 0;
    }

    // build new ticcmds for console player

    for (i = 0; i < newtics; i++) {
        if (!BuildNewTic()) {
            break;
        }
    }
}

//
// Invoked by the network engine when a complete set of ticcmds is
// available.
//

void D_ReceiveTic(int tic, ticcmd_t *ticcmds, boolean *players_mask)
{
    int i;

    // A player who joins a running game may get its first tics before
    // D_StartNetGame is done
    recvtic = tic;

    for (i = 0; i < NET_MAXPLAYERS; ++i) {
        if (!drone && i == localplayer && !players_mask[i]) {
            // This is us.  Don't overwrite it.
        }
        else {
            // Our own when we have just joined: the server made it up
            ticdata[recvtic % BACKUPTICS].cmds[i] = ticcmds[i];
            ticdata[recvtic % BACKUPTICS].ingame[i] = players_mask[i];
        }
    }

    // The server made up our move as we joined. Too late to make it, or we
    // made it too late: then the next ones sooner.
    if (!drone && players_mask[localplayer]) {
        if (tic >= maketic) {
            maketic = tic + 1;
        }
        else if (tic >= first_made_tic) {
            --lasttime;
        }
    }

    ++recvtic;
}

// Whether the game has room for the next tic, or it would take the place of
// one that is yet to run. Players never run out: the server waits for their
// moves. A spectator gets tics as they come, and may run them slower, as a
// hidden tab the browser holds back. Joining, everything that comes is kept
// for the game that arrives later, see LoadJoinSnapshot.

boolean D_HasRoomForTic(void)
{
    return join_state == JOIN_LOADING || recvtic - gametic / ticdup < BACKUPTICS;
}

//
// Start game loop
//
// Called after the screen is set but before the game starts running.
//

void D_StartGameLoop(void) { lasttime = GetAdjustedTime() / ticdup; }

//
// Block until the game start message is received from the server.
//

static void BlockUntilStart(net_gamesettings_t *settings, netgame_startup_callback_t callback)
{
    while (!NET_CL_GetSettings(settings)) {
        NET_CL_Run();
        NET_SV_Run();

        if (!net_client_connected) {
            I_Error("Lost connection to server");
        }

        if (callback != NULL && !callback(net_client_wait_data.ready_players, net_client_wait_data.num_players)) {
            I_Error("Netgame startup aborted.");
        }

        I_Sleep(100);
    }
}

void D_StartNetGame(net_gamesettings_t *settings, netgame_startup_callback_t callback)
{
    int i;

    offsetms = 0;
    recvtic = 0;

    settings->consoleplayer = 0;
    settings->num_players = local_players;
    settings->join_tic = -1;
    settings->player_classes[0] = player_class;

    //!
    // @category net
    //
    // Use original network client sync code rather than the improved
    // sync code.
    //
    settings->new_sync = !M_ParmExists("-oldsync");

    //!
    // @category net
    // @arg <n>
    //
    // Send n extra tics in every packet as insurance against dropped
    // packets.
    //

    i = M_CheckParmWithArgs("-extratics", 1);

    if (i > 0)
        settings->extratics = atoi(myargv[i + 1]);
    else
        settings->extratics = 1;

    //!
    // @category net
    // @arg <n>
    //
    // Reduce the resolution of the game by a factor of n, reducing
    // the amount of network bandwidth needed.
    //

    i = M_CheckParmWithArgs("-dup", 1);

    if (i > 0)
        settings->ticdup = atoi(myargv[i + 1]);
    else
        settings->ticdup = 1;

    if (net_client_connected) {
        // Send our game settings and block until game start is received
        // from the server.

        NET_CL_StartGame(settings);
        BlockUntilStart(settings, callback);

        // Read the game settings that were received.
        NET_CL_GetSettings(settings);
    }

    if (drone) {
        settings->consoleplayer = 0;
    }

    // Joining a running game: the receive window starts at the tic we
    // join at, the game comes on its own, see TryRunTics

    if (settings->join_tic >= 0) {
        join_state = JOIN_LOADING;
        join_start_ms = I_GetTimeMS();
        maketic = gametic = settings->join_tic;
        if (recvtic < settings->join_tic) {
            recvtic = settings->join_tic;
        }
    }

    // Set the local player and playeringame[] values.

    localplayer = settings->consoleplayer;

    for (i = 0; i < NET_MAXPLAYERS; ++i) {
        local_playeringame[i] = i < settings->num_players;
    }

    // Copy settings to global variables.

    ticdup = settings->ticdup;
    new_sync = settings->new_sync;

    if (ticdup < 1) {
        I_Error("D_StartNetGame: invalid ticdup value (%d)", ticdup);
    }

    // TODO: Message disabled until we fix new_sync.
    // if (!new_sync)
    //{
    //    printf("Syncing netgames like Vanilla Doom.\n");
    //}
}

boolean D_InitNetGame(net_connect_data_t *connect_data)
{
    boolean result = false;
    net_addr_t *addr = NULL;
    int i;

    // Call D_QuitNetGame on exit:

    I_AtExit(D_QuitNetGame, true);

    player_class = connect_data->player_class;

    //!
    // @category net
    //
    // Start a multiplayer server, listening for connections.
    //

    if (M_CheckParm("-server") > 0 || M_CheckParm("-privateserver") > 0) {
        NET_SV_Init();
        NET_SV_AddModule(&net_loop_server_module);
        NET_SV_AddModule(&net_mqtt_module);
        net_loop_client_module.InitClient();
        addr = net_loop_client_module.ResolveAddress(NULL);
        NET_ReferenceAddress(addr);
    }
    else {
        //!
        // @arg <id>
        // @category net
        //
        // Connect to a multiplayer server with the given MQTT peer id.
        //

        i = M_CheckParmWithArgs("-connect", 1);

        if (i > 0) {
            net_mqtt_module.InitClient();
            addr = net_mqtt_module.ResolveAddress(myargv[i + 1]);
            NET_ReferenceAddress(addr);
        }
    }

    if (addr != NULL) {
        if (M_CheckParm("-drone") > 0) {
            connect_data->drone = true;
        }

        if (!NET_CL_Connect(addr, connect_data)) {
            I_Error("doom: 7, could not join: %s\n", net_client_reject_reason);
        }

        NET_ReleaseAddress(addr);

        // Wait for launch message received from server.
        NET_WaitForLaunch();

        result = true;
    }

    return result;
}

//
// D_QuitNetGame
// Called before quitting to leave a net game
// without hanging the other players
//
void D_QuitNetGame(void)
{
    NET_SV_Shutdown();
    NET_CL_Disconnect();
}

static int GetLowTic(void)
{
    int lowtic;

    lowtic = maketic;

    if (net_client_connected) {
        if (drone || join_state != JOIN_NONE || recvtic < lowtic) {
            lowtic = recvtic;
        }
    }

    return lowtic;
}

static int frameon;
static int frameskip[4];
static int oldnettics;

static void OldNetSync(void)
{
    unsigned int i;
    int keyplayer = -1;

    frameon++;

    // ideally maketic should be 1 - 3 tics above lowtic
    // if we are consistantly slower, speed up time

    for (i = 0; i < NET_MAXPLAYERS; i++) {
        if (local_playeringame[i]) {
            keyplayer = i;
            break;
        }
    }

    if (keyplayer < 0) {
        // If there are no players, we can never advance anyway

        return;
    }

    if (localplayer == keyplayer) {
        // the key player does not adapt
    }
    else {
        if (maketic <= recvtic) {
            lasttime--;
            // printf ("-");
        }

        frameskip[frameon & 3] = oldnettics > recvtic;
        oldnettics = maketic;

        if (frameskip[0] && frameskip[1] && frameskip[2] && frameskip[3]) {
            skiptics = 1;
            // printf ("+");
        }
    }
}

// Returns true if there are players in the game:

static boolean PlayersInGame(void)
{
    boolean result = false;
    unsigned int i;

    // If we are connected to a server, check if there are any players
    // in the game.

    if (net_client_connected) {
        for (i = 0; i < NET_MAXPLAYERS; ++i) {
            result = result || local_playeringame[i];
        }
    }

    // Whether single or multi-player, unless we are running as a drone,
    // we are in the game.

    if (!drone) {
        result = true;
    }

    return result;
}

// When using ticdup, certain values must be cleared out when running
// the duplicate ticcmds.

static void TicdupSquash(ticcmd_set_t *set)
{
    ticcmd_t *cmd;
    unsigned int i;

    for (i = 0; i < NET_MAXPLAYERS; ++i) {
        cmd = &set->cmds[i];
        cmd->chatchar = 0;
        if (cmd->buttons & BT_SPECIAL) cmd->buttons = 0;
    }
}

// When running in single player mode, clear all the ingame[] array
// except the local players.

static void SinglePlayerClear(ticcmd_set_t *set)
{
    unsigned int i;

    for (i = local_players; i < NET_MAXPLAYERS; ++i) {
        if (i != localplayer) {
            set->ingame[i] = false;
        }
    }
}

// Load the game for a player who joins it, once it is there. Returns false
// until then.

static boolean LoadJoinSnapshot(void)
{
    int tic = loop_interface->LoadSnapshot(recvtic);

    if (tic < 0) {
        if (I_GetTimeMS() - join_start_ms > JOIN_TIMEOUT_MS) {
            I_Error("doom: 7, could not join: the game didn't arrive");
        }
        return false;
    }

    if (recvtic - tic > BACKUPTICS) {
        I_Error("doom: 7, could not join: the game arrived too late");
    }

    NET_Log("client: joined at tic %d, received up to %d", tic, recvtic);
    gametic = tic;
    join_state = JOIN_CATCHING_UP;

    return true;
}

// Caught up with the game after joining: from now on we play

static void JoinedGame(void)
{
    join_state = JOIN_NONE;

    if (!drone) {
        maketic = first_made_tic = recvtic + JOIN_LEAD;
        lasttime = GetAdjustedTime() / ticdup;
    }
}

// Players who join wait for the game as it is at the tic they join, or at
// a later one: between levels the game can't be saved

static void SendSnapshots(void)
{
    const char *path = NULL;
    byte *data = NULL;
    int len = 0;
    int i = 0;

    while (i < num_snapshot_requests) {
        snapshot_request_t *request = &snapshot_requests[i];

        if (request->tic > gametic) {
            ++i;
            continue;
        }

        if (path == NULL) {
            path = loop_interface->SaveSnapshot();

            if (path == NULL) {
                return;
            }

            len = M_ReadFile(path, &data);
        }

        NET_Log("server: sending tic %d to %s, %d bytes", gametic, NET_AddrToString(request->addr), len);
        NET_MQTT_SendSnapshot(request->addr, data, len);
        NET_ReleaseAddress(request->addr);
        *request = snapshot_requests[--num_snapshot_requests];
    }

    if (data != NULL) {
        Z_Free(data);
    }
}

void D_RequestSnapshot(int tic, net_addr_t *addr)
{
    if (num_snapshot_requests == arrlen(snapshot_requests)) {
        return;
    }

    NET_ReferenceAddress(addr);
    snapshot_requests[num_snapshot_requests].tic = tic;
    snapshot_requests[num_snapshot_requests].addr = addr;
    ++num_snapshot_requests;
}

//
// TryRunTics
//

void TryRunTics(void)
{
    int i;
    int lowtic;
    int entertic;
    static int oldentertics;
    int realtics;
    int availabletics;
    int counts;

    // get real tics
    entertic = I_GetTime() / ticdup;
    realtics = entertic - oldentertics;
    oldentertics = entertic;

    // in singletics mode, run a single tic every time this function
    // is called.

    if (singletics) {
        BuildNewTic();
    }
    else {
        NetUpdate();
    }

    if (join_state == JOIN_LOADING && !LoadJoinSnapshot()) {
        return;
    }

    lowtic = GetLowTic();

    availabletics = lowtic - gametic / ticdup;

    // decide how many tics to run

    if (new_sync) {
        counts = availabletics;
    }
    else {
        // decide how many tics to run
        if (realtics < availabletics - 1)
            counts = realtics + 1;
        else if (realtics < availabletics)
            counts = realtics;
        else
            counts = availabletics;

        if (counts < 1) counts = 1;

        if (net_client_connected) {
            OldNetSync();
        }
    }

    if (counts < 1) counts = 1;

    // wait for new tics if needed
    while (!PlayersInGame() || lowtic < gametic / ticdup + counts) {
        NetUpdate();

        lowtic = GetLowTic();

        if (lowtic < gametic / ticdup) I_Error("TryRunTics: lowtic < gametic");

        // Still no tics to run? Return and let the browser deliver packets,
        // the main loop calls again next frame. Sleeping here would go
        // through setTimeout, which hidden tabs delay to a second or more.
        if (lowtic < gametic / ticdup + counts) {
            return;
        }
    }

    // run the count * ticdup dics
    while (counts--) {
        ticcmd_set_t *set;

        if (!PlayersInGame()) {
            return;
        }

        set = &ticdata[(gametic / ticdup) % BACKUPTICS];

        if (!net_client_connected) {
            SinglePlayerClear(set);
        }

        for (i = 0; i < ticdup; i++) {
            if (gametic / ticdup > lowtic) I_Error("gametic>lowtic");

            memcpy(local_playeringame, set->ingame, sizeof(local_playeringame));

            if (num_snapshot_requests > 0) {
                SendSnapshots();
            }

            loop_interface->RunTic(set->cmds, set->ingame);
            gametic++;

            // modify command for duplicated tics

            TicdupSquash(set);
        }

        NetUpdate(); // check for new console commands
    }

    if (join_state == JOIN_CATCHING_UP && gametic >= recvtic) {
        JoinedGame();
    }
}

void D_RegisterLoopCallbacks(loop_interface_t *i) { loop_interface = i; }

// TODO: Move nonvanilla demo functions into a dedicated file.
#include "m_misc.h"
#include "w_wad.h"

static boolean StrictDemos(void)
{
    //!
    // @category demo
    //
    // When recording or playing back demos, disable any extensions
    // of the vanilla demo format - record demos as vanilla would do,
    // and play back demos as vanilla would do.
    //
    return M_ParmExists("-strictdemos");
}

// If the provided conditional value is true, we're trying to record
// a demo file that will include a non-vanilla extension. The function
// will return true if the conditional is true and it's allowed to use
// this extension (no extensions are allowed if -strictdemos is given
// on the command line). A warning is shown on the console using the
// provided string describing the non-vanilla expansion.
boolean D_NonVanillaRecord(boolean conditional, const char *feature)
{
    if (!conditional || StrictDemos()) {
        return false;
    }

    printf("Warning: Recording a demo file with a non-vanilla extension "
           "(%s). Use -strictdemos to disable this extension.\n",
           feature);

    return true;
}

// Returns true if the given lump number corresponds to data from a .lmp
// file, as opposed to a WAD.
static boolean IsDemoFile(int lumpnum)
{
    char *lower;
    boolean result;

    lower = M_StringDuplicate(lumpinfo[lumpnum]->wad_file->path);
    M_ForceLowercase(lower);
    result = M_StringEndsWith(lower, ".lmp");
    free(lower);

    return result;
}

// If the provided conditional value is true, we're trying to play back
// a demo that includes a non-vanilla extension. We return true if the
// conditional is true and it's allowed to use this extension, checking
// that:
//  - The -strictdemos command line argument is not provided.
//  - The given lumpnum identifying the demo to play back identifies a
//    demo that comes from a .lmp file, not a .wad file.
//  - Before proceeding, a warning is shown to the user on the console.
boolean D_NonVanillaPlayback(boolean conditional, int lumpnum, const char *feature)
{
    if (!conditional || StrictDemos()) {
        return false;
    }

    if (!IsDemoFile(lumpnum)) {
        printf("Warning: WAD contains demo with a non-vanilla extension "
               "(%s)\n",
               feature);
        return false;
    }

    printf("Warning: Playing back a demo file with a non-vanilla extension "
           "(%s). Use -strictdemos to disable this extension.\n",
           feature);

    return true;
}
