{$INCLUDE "options.inc"}

unit uCursor;

interface

procedure init;
procedure resetPosition;
procedure resetPositionDelta();
procedure updatePositionDelta(xrel, yrel: LongInt);
procedure updatePosition();
procedure handlePositionUpdate(x, y: LongInt);

implementation

uses SDLh, uVariables, uTypes, uConsts;

procedure init;
begin
    SDL_ShowCursor(SDL_DISABLE);
    resetPosition();
{$IFNDEF USE_TOUCH_INTERFACE}
    SDL_SetRelativeMouseMode(SDL_TRUE);
{$ENDIF}
end;

procedure resetPosition;
begin
    if GameType = gmtRecord then
        exit;
    SDL_WarpMouse(cScreenWidth div 2, cScreenHeight div 2);
    resetPositionDelta();
end;

procedure resetPositionDelta();
begin
    CursorPointDelta.X:= 0;
    CursorPointDelta.Y:= 0;
end;

procedure updatePositionDelta(xrel, yrel: LongInt);
begin
    CursorPointDelta.X:= CursorPointDelta.X + xrel;
    CursorPointDelta.Y:= CursorPointDelta.Y + yrel;
end;

procedure updatePosition();
begin
    handlePositionUpdate(CursorPointDelta.X, CursorPointDelta.Y);
    resetPositionDelta();
end;

procedure handlePositionUpdate(x, y: LongInt);
begin
    CursorPoint.X:= CursorPoint.X + x;
    CursorPoint.Y:= CursorPoint.Y - y;
    // party mode: while the hog is idle and no targeting weapon or shot holds
    // the camera, a cursor delta steers the whole camera (free look). It ends
    // when the hog moves, jumps, aims or attacks, a weapon is selected or the
    // turn changes - MoveCamera re-attaches the camera to the hog then.
    if isPartyMode and ((x <> 0) or (y <> 0)) and (not isCursorVisible)
       and (not bShowAmmoMenu) and (not PlacingHogs)
       and (CurrentHedgehog <> nil) and (CurrentHedgehog^.Gear <> nil)
       and ((CurrentHedgehog^.Gear^.State and gstHHDriven) <> 0)
       and ((CurrentHedgehog^.Gear^.State and (gstMoving or gstAttacking or gstAttacked)) = 0)
       and ((CurrentHedgehog^.Gear^.Message and (gmLeft or gmRight or gmUp or gmDown or gmLJump or gmHJump)) = 0)
       and ((FollowGear = nil) or (FollowGear = CurrentHedgehog^.Gear)) then
        partyFreeLook:= true
end;

end.
