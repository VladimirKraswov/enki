"""Bounded engineering calculations with explicit units and validity domains."""
import math


def positive(*values):
    if not all(type(x) in (int,float) and math.isfinite(x) and 1e-9 <= x <= 1e12 for x in values):
        raise ValueError('Expected positive finite engineering inputs')


def beam(length_mm,width_mm,height_mm,force_n,young_mpa,yield_mpa,required_factor,max_deflection_mm):
    positive(length_mm,width_mm,height_mm,force_n,young_mpa,yield_mpa,required_factor,max_deflection_mm)
    if required_factor < 1: raise ValueError('Safety factor below one')
    inertia=width_mm*height_mm**3/12
    stress=force_n*length_mm*height_mm/(2*inertia)
    deflection=force_n*length_mm**3/(3*young_mpa*inertia)
    valid=length_mm/height_mm>=10 and deflection/length_mm<=.05 and stress<yield_mpa
    return dict(I_mm4=inertia,stress_mpa=stress,deflection_mm=deflection,yield_factor=yield_mpa/stress,
                within_model=valid,passes_screen=valid and yield_mpa/stress>=required_factor and deflection<=max_deflection_mm,
                assumptions='Fixed rectangular cantilever, static tip force, isotropic linear elasticity, bending about width. Not FEA, fatigue, joint or printed-layer strength.')


def thermal(power_w,ambient_c,flow_m3_h,rho,cp,thermal_resistance_k_w,max_temp_c):
    positive(power_w,flow_m3_h,rho,cp,thermal_resistance_k_w)
    if not all(math.isfinite(t) and -273.15<t<3000 for t in (ambient_c,max_temp_c)):
        raise ValueError('Invalid temperatures')
    rise=3600*power_w/(flow_m3_h*rho*cp)
    hot=ambient_c+rise+thermal_resistance_k_w*power_w
    return dict(air_rise_k=rise,outlet_c=ambient_c+rise,estimated_hotspot_c=hot,margin_k=max_temp_c-hot,
                assumptions='Steady, all power to air, specified actual flow, thermal resistance from hotspot to outlet air, no bypass. Not a measured temperature.')


def section(w,h,gradient,mu,n):
    # Fully developed axial momentum: -Laplace(u)=(-dp/dz)/mu. No slip on all four walls.
    nx,ny=(n,round(n*h/w)) if w>=h else (round(n*w/h),n)
    ax,ay=(nx/w)**2,(ny/h)**2
    denom=2*(ax+ay)
    omega=2/(1+math.sin(math.pi/n))
    source=gradient/mu
    grid=[[0.]*(nx+1) for _ in range(ny+1)]
    for step in range(1,1501):
        peak=0.
        for j in range(1,ny):
            row=grid[j]
            for i in range(1,nx):
                residual=source+ax*(row[i-1]+row[i+1])+ay*(grid[j-1][i]+grid[j+1][i])-denom*row[i]
                peak=max(peak,abs(residual))
                row[i]+=omega*residual/denom
        if peak/source<1e-7:break
    else: raise ValueError('Momentum solver did not converge')
    return dict(grid=[nx,ny],mean_m_s=sum(map(sum,grid))/(nx*ny),peak_m_s=max(map(max,grid)),iterations=step,relative_residual=peak/source)


def duct(width_mm,height_mm,length_mm,pressure_drop_pa,viscosity_pa_s,density_kg_m3):
    positive(width_mm,height_mm,length_mm,pressure_drop_pa,viscosity_pa_s,density_kg_m3)
    w,h=sorted((width_mm/1000,height_mm/1000),reverse=True)
    if w/h>4: raise ValueError('Aspect ratio > 4 outside supported grids')
    gradient=pressure_drop_pa*1000/length_mm
    meshes=[section(w,h,gradient,viscosity_pa_s,n) for n in (24,48,96)]
    reference=gradient*h*h/(12*viscosity_pa_s)*(1-192*h/(w*math.pi**5)*sum(math.tanh(k*math.pi*w/(2*h))/k**5 for k in range(1,202,2)))
    speed=meshes[-1]['mean_m_s']
    dh=2*w*h/(w+h)
    re=density_kg_m3*speed*dh/viscosity_pa_s
    error=abs(speed/reference-1)
    delta=abs(speed/meshes[-2]['mean_m_s']-1)
    if re>=2000:raise ValueError('Outside laminar regime; no turbulent prediction')
    if delta>.02 or error>.01:raise ValueError('Mesh independence or analytical comparison failed')
    return dict(meshes=meshes,reference_m_s=reference,relative_error=error,grid_change=delta,reynolds=re,
                flow_m3_h=speed*w*h*3600,estimated_entry_length_mm=0.05*re*dh*1000,
                assumptions='Fully developed laminar Newtonian flow, straight rectangular section, static pressure drop in developed region only. Not a fan, reducer, heat sink or 3D turbulent simulation.')


def process(part_min_mm,part_max_mm,mate_min_mm,mate_max_mm,required_clearance_mm,wall_mm,line_mm,perimeters,bed_xyz_mm,part_xyz_mm,measured):
    if len(bed_xyz_mm)!=3 or len(part_xyz_mm)!=3 or type(perimeters)!=int or not 1<=perimeters<=100:
        raise ValueError('Need three axes and integer perimeter count')
    positive(part_min_mm,part_max_mm,mate_min_mm,mate_max_mm,wall_mm,line_mm,*bed_xyz_mm,*part_xyz_mm)
    if not math.isfinite(required_clearance_mm) or required_clearance_mm<0 or part_min_mm>part_max_mm or mate_min_mm>mate_max_mm:
        raise ValueError('Invalid measurement interval or clearance')
    gaps=[mate_min_mm-part_max_mm,mate_max_mm-part_min_mm]
    fit=all(a<=b for a,b in zip(part_xyz_mm,bed_xyz_mm))
    walls=wall_mm>=line_mm*perimeters
    return dict(diametral_clearance_mm=gaps,clearance_ok=gaps[0]>=required_clearance_mm,bed_ok=fit,wall_budget_ok=walls,
                evidence='user-reported measurements' if measured else 'nominal limits only',
                assumptions='External part in internal mate. Fixed print orientation. No verification of material, overhangs, bridges, actual extrusion or metrology.')
