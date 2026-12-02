#include <Arduino.h>
#include <WiFi.h>
#include <esp_arduino_version.h>
#include <esp_system.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <MQTT.h>
#include <mbedtls/md.h>
#include "controller.h"

#if __has_include("device.local.h")
#include "device.local.h"
#endif
#ifndef DEVICE_CONTROL_KEY
#define DEVICE_CONTROL_KEY ""
#endif
#ifndef AQUARIUM_TOPIC
#define AQUARIUM_TOPIC "akuarium/kelompok4f/panel"
#endif
#ifndef MQTT_BROKER
#define MQTT_BROKER "broker.hivemq.com"
#endif

using namespace aquarium;
constexpr int PH=34, TURB=35, TEMP=4, TRIG=5, ECHO=18;
constexpr int REFILL=25, DRAIN=26, HEAT=14, FAN=33, PIEZO=27;
constexpr int PWM_REFILL=0, PWM_FAN=1, PWM_ALARM=2;
constexpr unsigned NETWORK_INTERVAL=5000;
const char* topicTelemetry=AQUARIUM_TOPIC "/telemetri";
const char* topicStatus=AQUARIUM_TOPIC "/status";
const char* topicCommand=AQUARIUM_TOPIC "/perintah";
const char* controlKey=DEVICE_CONTROL_KEY;

struct Frame { char payload[520]; State state; };
struct Command { char action[12]; char value[8]; };
QueueHandle_t outbox;
QueueHandle_t commands;
OneWire oneWire(TEMP);
DallasTemperature waterTemp(&oneWire);
Control controller;
Mode mode=Mode::Auto;
Outputs manual;
char bootId[9];
unsigned long long lastNonce=0;
uint32_t lastManual=0;
uint32_t lastSense=0;
float lastTemperature=27.5f;
float lastLevel=87;

template <unsigned N> struct Window {
  float readings[N]{};
  unsigned index=0, count=0;
  void add(float value) { readings[index]=value; index=(index+1)%N; if(count<N) ++count; }
  float average() const {
    float total=0;
    for(unsigned i=0;i<count;++i) total+=readings[i];
    return count?total/count:0;
  }
  float median() const {
    if(count<3) return average();
    const float a=readings[0], b=readings[1], c=readings[2];
    return a+b+c-minf(a,minf(b,c))-maxf(a,maxf(b,c));
  }
};
Window<5> phWindow, turbWindow, tempWindow;
Window<3> levelWindow;

void setupPwm() {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(REFILL,5000,8);
  ledcAttach(FAN,5000,8);
  ledcAttach(PIEZO,2050,8);
#else
  ledcSetup(PWM_REFILL,5000,8); ledcAttachPin(REFILL,PWM_REFILL);
  ledcSetup(PWM_FAN,5000,8); ledcAttachPin(FAN,PWM_FAN);
  ledcSetup(PWM_ALARM,2050,8); ledcAttachPin(PIEZO,PWM_ALARM);
#endif
}
void applyOutputs(const Outputs& o,uint32_t now) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(REFILL,o.refill*255/100);
  ledcWrite(FAN,o.fan*255/100);
  ledcWrite(PIEZO,o.alarm?128:0);
#else
  ledcWrite(PWM_REFILL,o.refill*255/100);
  ledcWrite(PWM_FAN,o.fan*255/100);
  ledcWrite(PWM_ALARM,o.alarm?128:0);
#endif
  digitalWrite(DRAIN,o.drain?HIGH:LOW);
  digitalWrite(HEAT,o.heater && now%10000 < unsigned(o.heater)*100 ? HIGH:LOW);
}

float levelPercent() {
  digitalWrite(TRIG,LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG,HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG,LOW);
  const auto pulse=pulseIn(ECHO,HIGH,25000);
  if(!pulse) return NAN;
  const float distance=pulse/58.0f;
  return clip((40.0f-distance)*2.5f,0,100);
}
Sensors measure() {
  phWindow.add(analogRead(PH)*14.0f/4095.0f);
  turbWindow.add(analogRead(TURB)*100.0f/4095.0f);
  const float t=waterTemp.getTempCByIndex(0);
  waterTemp.requestTemperatures();
  const bool goodTemp=std::isfinite(t) && t>=-55 && t<=125 && t!=85;
  if(goodTemp) { tempWindow.add(t); lastTemperature=tempWindow.average(); }
  const float raw=levelPercent();
  if(std::isfinite(raw)) { levelWindow.add(raw); lastLevel=levelWindow.median(); }
  return {phWindow.average(),turbWindow.average(),lastTemperature,lastLevel,
          std::isfinite(raw)?raw:lastLevel,goodTemp&&std::isfinite(raw)};
}

void operate(const Command& cmd) {
  const bool on=strcmp(cmd.value,"1")==0;
  if(strcmp(cmd.action,"mode")==0) {
    const bool isManual=strcmp(cmd.value,"MANUAL")==0;
    if (!isManual && strcmp(cmd.value,"AUTO")!=0) return;
    const Mode selected=isManual?Mode::Manual:Mode::Auto;
    if(selected!=mode) manual={};
    mode=selected;
    lastManual=millis();
    return;
  }
  if(mode!=Mode::Manual || (!on && strcmp(cmd.value,"0")!=0)) return;
  if(strcmp(cmd.action,"drain")==0){manual.drain=on?100:0;if(on) manual.refill=0;}
  else if(strcmp(cmd.action,"refill")==0){manual.refill=on?100:0;if(on) manual.drain=0;}
  else if(strcmp(cmd.action,"heater")==0){manual.heater=on?100:0;if(on) manual.fan=0;}
  else if(strcmp(cmd.action,"fan")==0){manual.fan=on?100:0;if(on) manual.heater=0;}
  else if(strcmp(cmd.action,"alarm")==0)manual.alarm=on?100:0;
  else return;
  lastManual=millis();
}

void validateCommand(String& topic,String& payload) {
  if(!controlKey[0] || topic!=topicCommand || payload.length()>150) return;
  char boot[9]{}, signature[65]{};
  unsigned long long nonce=0;
  Command command{};
  int consumed=0;
  if(sscanf(payload.c_str(),"%8[0-9a-f]:%llu:%11[a-z]:%7[A-Z01]:%64[0-9a-f]%n",
      boot,&nonce,command.action,command.value,signature,&consumed)!=5) return;
  if(consumed!=int(payload.length()) || strlen(signature)!=64 ||
     strcmp(boot,bootId)!=0 || nonce<=lastNonce) return;
  const int split=payload.lastIndexOf(':');
  if(split<0) return;
  unsigned char digest[32]{};
  const auto md=mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if(mbedtls_md_hmac(md,reinterpret_cast<const unsigned char*>(controlKey),strlen(controlKey),
      reinterpret_cast<const unsigned char*>(payload.c_str()),split,digest)!=0) return;
  const char* hex="0123456789abcdef";
  unsigned difference=0;
  for(unsigned i=0;i<32;++i){
    difference|=hex[digest[i]>>4]^signature[2*i];
    difference|=hex[digest[i]&15]^signature[2*i+1];
  }
  if(difference) return;
  if(xQueueSend(commands,&command,0)==pdTRUE) lastNonce=nonce;
}

void networkTask(void*) {
  WiFi.mode(WIFI_STA);
  WiFi.begin("Wokwi-GUEST","",6);
  WiFiClient transport;
  MQTTClient mqtt(768);
  mqtt.begin(MQTT_BROKER,1883,transport);
  mqtt.setTimeout(1300);
  mqtt.setWill(topicStatus,"{\"online\":false}",true,1);
  mqtt.onMessage(validateCommand);
  uint32_t lastTry=0, lastSent=0;
  State prior=State::Alarm;
  Frame frame{};
  bool pending=false;
  for(;;) {
    if(xQueueReceive(outbox,&frame,0)==pdTRUE) pending=true;
    const uint32_t now=millis();
    if(WiFi.status()==WL_CONNECTED && !mqtt.connected() && now-lastTry>=3000) {
      lastTry=now;
      const String id=String("akuarium-")+bootId;
      if(mqtt.connect(id.c_str())){
        Serial.println("MQTT READY");
        if(controlKey[0]) mqtt.subscribe(topicCommand,1);
        lastSent=now-NETWORK_INTERVAL;
        prior=frame.state==State::Idle?State::Alarm:State::Idle;
      }
    }
    if(mqtt.connected()) {
      mqtt.loop();
      if(pending && now-lastSent>=NETWORK_INTERVAL) {
        mqtt.publish(topicTelemetry,frame.payload,false,0);
        lastSent=now;
        pending=false;
        Serial.println(frame.payload);
      }
      if(frame.payload[0] && prior!=frame.state) {
        mqtt.publish(topicStatus,frame.payload,true,1);
        prior=frame.state;
      }
    }
    vTaskDelay(pdMS_TO_TICKS(35));
  }
}

void setup() {
  Serial.begin(115200);
  snprintf(bootId,sizeof bootId,"%08lx",(unsigned long)esp_random());
  pinMode(TRIG,OUTPUT); pinMode(ECHO,INPUT); pinMode(DRAIN,OUTPUT); pinMode(HEAT,OUTPUT);
  digitalWrite(DRAIN,LOW); digitalWrite(HEAT,LOW);
  analogReadResolution(12);
  setupPwm();
  waterTemp.begin();
  waterTemp.setWaitForConversion(false);
  waterTemp.requestTemperatures();
  outbox=xQueueCreate(1,sizeof(Frame));
  commands=xQueueCreate(12,sizeof(Command));
  if(outbox && commands)xTaskCreatePinnedToCore(networkTask,"mqtt",8192,nullptr,1,nullptr,0);
  Serial.println("Akuarium Pintar | ESP32");
}
void loop() {
  const uint32_t now=millis();
  if(commands) {
    Command command{};
    while(xQueueReceive(commands,&command,0)==pdTRUE) operate(command);
  }
  if(mode==Mode::Manual && now-lastManual>30000) { mode=Mode::Auto; manual={}; }
  if(now-lastSense>=1000) {
    lastSense=now;
    const auto input=measure();
    const auto stateBefore=controller.state;
    update(controller,input,mode,manual,now/1000);
    const auto& o=controller.outputs;
    const auto& d=controller.demand;
    Frame frame{};
    frame.state=controller.state;
    snprintf(frame.payload,sizeof frame.payload,
      "{\"online\":true,\"boot\":\"%s\",\"ph\":%.2f,\"turbidity\":%.1f,\"temperature\":%.1f,\"level\":%.1f,"
      "\"state\":\"%s\",\"mode\":\"%s\",\"kga\":%d,\"reason\":\"%s\",\"warning\":\"%s\","
      "\"demand\":{\"refill\":%d,\"heater\":%d,\"fan\":%d},"
      "\"outputs\":{\"drain\":%d,\"refill\":%d,\"heater\":%d,\"fan\":%d,\"alarm\":%d}}",
      bootId,input.ph,input.turbidity,input.temperature,input.level,stateName(controller.state),
      mode==Mode::Manual?"MANUAL":"AUTO",d.kga,reasonName(controller.reason),
      controller.temperatureWarning?"SUHU":"",d.refill,d.heater,d.fan,
      o.drain,o.refill,o.heater,o.fan,o.alarm);
    if(outbox)xQueueOverwrite(outbox,&frame);
    if(now/1000%5==1 || stateBefore!=controller.state) {
      Serial.printf("EDGE %s pH %.2f NTU %.1f suhu %.1f level %.1f KGA %d\n",
        stateName(controller.state),input.ph,input.turbidity,input.temperature,input.level,d.kga);
    }
  }
  applyOutputs(controller.outputs,now);
  delay(12);
}
