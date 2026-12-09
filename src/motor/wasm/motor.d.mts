// Types for the Emscripten module motor/build.sh writes (motor.mjs)
declare const createMotorSim: (opts?: { locateFile?: (f: string) => string }) => Promise<unknown>;
export default createMotorSim;
