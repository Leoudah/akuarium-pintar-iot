#pragma once
#include <cmath>
#include <cstdint>

namespace aquarium {

enum class State { Idle, Drain, Refill, Alarm };
enum class Reason { None, Overflow, Sensor, Timeout };
enum class Mode { Auto, Manual };
struct Sensors { float ph, turbidity, temperature, level, rawLevel; bool valid; };
struct Outputs { int drain = 0, refill = 0, heater = 0, fan = 0, alarm = 0; };
struct Demands { int kga, refill, heater, fan; };
struct Control {
  State state = State::Idle;
  Reason reason = Reason::None;
  Mode mode = Mode::Auto;
  Outputs outputs{};
  Demands demand{};
  unsigned highCount = 0, cooldown = 0;
  uint32_t cycleAt = 0;
  float previousLevel = -1;
  bool temperatureWarning = false;
};

inline float minf(float a, float b) { return a < b ? a : b; }
inline float maxf(float a, float b) { return a > b ? a : b; }
inline float clip(float x, float a, float b) { return maxf(a, minf(x,b)); }
inline float rise(float x, float a, float b) { return clip((x-a)/(b-a),0,1); }
inline float band(float x,float a,float b,float c,float d) {
  return minf(rise(x,a,b),1-rise(x,c,d));
}
inline int integer(float x) { return int(x + 0.5f); }

inline float centroid(float low, float middle, float high) {
  float area=0, weight=0;
  for (int point=0;point<=100;++point) {
    const float membership = maxf(
      minf(low,1-rise(point,10,40)),
      maxf(minf(middle,band(point,25,48,52,75)),minf(high,rise(point,55,83)))
    );
    area += membership;
    weight += point*membership;
  }
  return area>0 ? weight/area : 0;
}
inline int demand(float strength) {
  return strength>0 ? integer(centroid(0,1-strength,strength)*strength) : 0;
}

inline Demands fuzzy(const Sensors& input, float previousLevel) {
  const float neutral=band(input.ph,6.1f,6.9f,7.55f,8.65f);
  const float extreme=maxf(1-rise(input.ph,5.8f,6.65f),rise(input.ph,8.05f,8.8f));
  const float dirty=rise(input.turbidity,30,62);
  const float medium=band(input.turbidity,9,22,37,65);
  const float clear=1-rise(input.turbidity,9,26);
  const float kga=centroid(minf(clear,neutral),minf(medium,neutral),maxf(dirty,extreme));
  const float error=90-input.level;
  const float slowdown=rise(input.level-previousLevel,0.1f,2.8f);
  const float far=rise(error,12,30);
  const int refill=error>0 ? integer(clip(centroid(
    maxf(1-rise(error,2,13),slowdown*0.7f),band(error,4,14,24,36),
    maxf(0,far-slowdown*0.25f)),10,100)) : 0;
  return {integer(kga),refill,demand(1-rise(input.temperature,23.5f,27)),
          demand(rise(input.temperature,28,33))};
}

inline void update(Control& c,const Sensors& sensor,Mode mode,const Outputs& manual,uint32_t now) {
  if (c.mode!=mode) {
    c.state=State::Idle;
    c.reason=Reason::None;
    c.cycleAt=now;
  }
  c.mode=mode;
  c.outputs={};
  c.temperatureWarning=false;
  c.demand=fuzzy(sensor,c.previousLevel<0 ? sensor.level:c.previousLevel);
  c.previousLevel=sensor.level;
  if (c.cooldown) --c.cooldown;
  c.highCount=c.demand.kga>=60 ? c.highCount+1 : 0;
  const float low=minf(sensor.rawLevel,sensor.level), high=maxf(sensor.rawLevel,sensor.level);
  const bool invalid=!sensor.valid;
  const bool overflow=high>=95;
  const bool expiry=(c.state==State::Drain || c.state==State::Refill) && now-c.cycleAt>=180;
  const bool timedOut=c.state==State::Alarm && c.reason==Reason::Timeout;
  const bool recovering=c.state==State::Alarm && c.reason==Reason::Overflow && high>=92;
  if (invalid || overflow || expiry || timedOut || recovering) {
    c.state=State::Alarm;
    c.reason=invalid?Reason::Sensor:overflow?Reason::Overflow:
      (expiry||timedOut)?Reason::Timeout:Reason::Overflow;
    c.outputs.alarm=100;
    return;
  }
  if(c.state==State::Alarm) c.state=State::Idle;
  c.reason=Reason::None;
  c.temperatureWarning=sensor.temperature<24 || sensor.temperature>30;
  const auto setState=[&](State state){
    if (c.state!=state) c.cycleAt=now;
    c.state=state;
  };
  if(mode==Mode::Manual) {
    const bool drain=manual.drain && low>40;
    const bool refill=manual.refill && high<95 && !drain;
    setState(drain?State::Drain:refill?State::Refill:State::Idle);
    c.outputs.drain=drain?100:0;
    c.outputs.refill=refill?100:0;
    c.outputs.heater=manual.heater && low>=50 ?100:0;
    c.outputs.fan=manual.fan && !c.outputs.heater ?100:0;
    c.outputs.alarm=manual.alarm || c.temperatureWarning ?100:0;
    return;
  }
  if(c.state==State::Idle && low<=42) setState(State::Refill);
  else if(c.state==State::Idle && !c.cooldown && c.highCount>=2) setState(State::Drain);
  else if(c.state==State::Drain && low<=40) setState(State::Refill);
  else if(c.state==State::Refill && high>=90) {
    setState(State::Idle);
    c.cooldown=30;
    c.highCount=0;
  }
  if(c.state==State::Drain && low>40) c.outputs.drain=100;
  if(c.state==State::Refill && high<90) c.outputs.refill=c.demand.refill;
  c.outputs.heater=low>=50 ?c.demand.heater:0;
  c.outputs.fan=c.demand.fan;
  c.outputs.alarm=c.temperatureWarning?100:0;
}
inline const char* stateName(State state) {
  if(state==State::Drain) return "DRAIN";
  if(state==State::Refill) return "REFILL";
  if(state==State::Alarm) return "ALARM";
  return "IDLE";
}
inline const char* reasonName(Reason reason) {
  if(reason==Reason::Overflow) return "OVERFLOW";
  if(reason==Reason::Sensor) return "SENSOR";
  if(reason==Reason::Timeout) return "TIMEOUT";
  return "";
}

} // namespace aquarium
