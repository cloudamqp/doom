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
//     Replays of network games, see d_replay.c.
//

#ifndef __D_REPLAY__
#define __D_REPLAY__

#include "d_ticcmd.h"
#include "doomtype.h"

// -recordreplay <dir>: record the game, in segments there
void D_StartRecording(void);

// The moves of the tic that runs, as G_Ticker has them
void D_RecordMoves(void);

// A tic has run: the game as it is now may start a segment
void D_RecordTicEnd(void);

// -playreplay <dir>: play the replay there instead of a network game.
// Returns false without one.
boolean D_StartReplay(void);

boolean D_PlayingReplay(void);

// Runs the tics that are due, instead of TryRunTics
void D_ReplayFrame(void);

// A tic of the game, with the moves of the players in it, see d_net.c
void D_RunTic(ticcmd_t *cmds, boolean *ingame);

#endif
